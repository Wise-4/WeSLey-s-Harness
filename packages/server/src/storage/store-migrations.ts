import type { TaskState } from "@myharness/shared";
import { globalMemoryWorkspace, memoryProfileDocPrefix } from "./knowledge.js";
import { backfillRoomSearch, backfillTaskMemory, candidateSchema, knowledgeIndexes, memoryItemColumns, roomSearchSchema, schema } from "./schema.js";
import type { StoreDatabase } from "./store-database.js";
import type { RoomRecord } from "./store-types.js";

type StoredOrganization = Omit<NonNullable<TaskState["organization"]>, "phase" | "resumePhase"> & {
  phase?: string;
  resumePhase?: string;
};
type StoredTaskState = Omit<TaskState, "organization"> & { organization?: StoredOrganization };

export function migrateStore(database: StoreDatabase): void {
  database.exec("PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  database.registerSearchFunction();
  database.transaction(() => {
    const needsTaskBackfill = !database.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_memories'").get();
    database.exec(schema);
    if (needsTaskBackfill) database.exec(backfillTaskMemory);
    // 旧表可能在删房后复用末尾候选的 ID，旧页面的确认不能命中新记录。
    if (database.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_candidates' AND sql NOT LIKE '%AUTOINCREMENT%'").get()) {
      database.exec(`ALTER TABLE memory_candidates RENAME TO previous_candidates;
        DROP INDEX memory_candidate_origin;
        DROP INDEX memory_candidates_pending;
        DROP INDEX memory_candidate_source;
        ${candidateSchema}
        INSERT INTO memory_candidates (id,target,key,workspace_id,room_id,source_event_id,content,reason,created_at,state)
        SELECT id,target,key,workspace_id,room_id,source_event_id,content,reason,created_at,state FROM previous_candidates;
        DROP TABLE previous_candidates;`);
      retireLegacyCandidates(database);
    }
    if (!database.prepare("PRAGMA table_info(workspaces)").all().some(({ name }) => name === "settings_json")) {
      database.exec("ALTER TABLE workspaces ADD COLUMN settings_json TEXT");
    }
    if (!database.prepare("PRAGMA table_info(workspaces)").all().some(({ name }) => name === "deleted_at")) {
      database.exec("ALTER TABLE workspaces ADD COLUMN deleted_at INTEGER");
    }
    const roleFields = new Set(database.prepare("PRAGMA table_info(roles)").all().map(({ name }) => name));
    if (!roleFields.has("avatar")) {
      database.exec("ALTER TABLE roles ADD COLUMN avatar TEXT");
    }
    if (!roleFields.has("isolate_host_plugins")) {
      database.exec("ALTER TABLE roles ADD COLUMN isolate_host_plugins INTEGER");
    }
    if (!roleFields.has("routing_json")) database.exec("ALTER TABLE roles ADD COLUMN routing_json TEXT");
    if (!database.prepare("PRAGMA table_info(room_role_sessions)").all().some(({ name }) => name === "routing_context")) {
      database.exec("ALTER TABLE room_role_sessions ADD COLUMN routing_context TEXT");
    }
    const attemptFields = new Set(database.prepare("PRAGMA table_info(worker_attempts)").all().map(({ name }) => name));
    if (!attemptFields.has("execution_json")) database.exec("ALTER TABLE worker_attempts ADD COLUMN execution_json TEXT");
    if (!attemptFields.has("failure_kind")) database.exec("ALTER TABLE worker_attempts ADD COLUMN failure_kind TEXT");
    if (!attemptFields.has("task_source_event_id")) database.exec("ALTER TABLE worker_attempts ADD COLUMN task_source_event_id INTEGER");
    const roomFields = new Set(database.prepare("PRAGMA table_info(rooms)").all().map(({ name }) => name));
    if (!roomFields.has("archived_at")) database.exec("ALTER TABLE rooms ADD COLUMN archived_at INTEGER");
    if (!roomFields.has("project_root")) database.exec("ALTER TABLE rooms ADD COLUMN project_root TEXT");
    if (!roomFields.has("state_revision")) database.exec("ALTER TABLE rooms ADD COLUMN state_revision INTEGER NOT NULL DEFAULT 0");
    database.exec(`UPDATE rooms SET project_root = (SELECT repo_root FROM workspaces WHERE id = rooms.workspace_id)
      WHERE project_root IS NULL`);
    database.exec(`INSERT INTO workspace_projects (workspace_id, repo_root, name, default_branch, settings_json, position, created_at)
      SELECT w.id, w.repo_root, w.name, w.default_branch, w.settings_json, 0, w.created_at
      FROM workspaces AS w WHERE w.id <> '${globalMemoryWorkspace}'
        AND NOT EXISTS (SELECT 1 FROM workspace_projects AS p WHERE p.workspace_id = w.id)`);
    const fields = new Set(database.prepare("PRAGMA table_info(memory_items)").all().map(({ name }) => name));
    for (const [name, definition] of Object.entries(memoryItemColumns)) {
      if (!fields.has(name)) database.exec(`ALTER TABLE memory_items ADD COLUMN ${name} ${definition}`);
    }
    if (!database.prepare("PRAGMA table_info(knowledge_docs)").all().some(({ name }) => name === "archived_at")) {
      database.exec("ALTER TABLE knowledge_docs ADD COLUMN archived_at INTEGER");
    }
    database.exec(knowledgeIndexes);
    const needsRoomSearchBackfill = !database.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'room_search_entries'").get();
    database.exec(roomSearchSchema);
    if (needsRoomSearchBackfill) database.exec(backfillRoomSearch);
    database.prepare(`INSERT INTO workspaces (id, name, repo_root, default_branch, created_at)
      VALUES (?, ?, ?, '', 0) ON CONFLICT (id) DO NOTHING`).run(globalMemoryWorkspace, globalMemoryWorkspace, globalMemoryWorkspace);
    normalizeLegacyNeonState(database);
  });
}

function normalizeLegacyNeonState(database: StoreDatabase): void {
  const rooms = database.all<{ id: string; status: RoomRecord["status"]; taskStateJson: string; mandateEpoch: number }>(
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
      database.statement("UPDATE rooms SET task_state_json = ?, state_revision = state_revision + 1 WHERE id = ?")
        .run(JSON.stringify(state), row.id);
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
    database.statement("UPDATE rooms SET status = ?, mandate_epoch = ?, task_state_json = ?, state_revision = state_revision + 1 WHERE id = ?")
      .run(protectedProcess ? row.status : "idle", state.mandateEpoch, JSON.stringify(state), row.id);
  }
  const queued = database.all<{ id: string; inputJson: string; neonRoleId: string | null }>(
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
      // 保留旧显式 queue 的串行屏障，其他旧转交仍按只读咨询恢复。
      if (input.mode !== "queue") input.mode = "consult";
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
    database.statement("UPDATE room_message_queue SET input_json = ? WHERE id = ?").run(JSON.stringify(input), row.id);
  }
}

function retireLegacyCandidates(database: StoreDatabase): void {
  // 旧建议没有原条目快照，不能用它替换随后生效或已经撤销的偏好。
  database.statement(`UPDATE memory_candidates AS c SET state='dismissed'
    WHERE c.state='pending' AND c.target='preference' AND c.previous_json IS NULL AND EXISTS (
      SELECT 1 FROM events AS change WHERE change.kind='memory.updated'
        AND json_extract(change.payload_json,'$.entryId')=? || c.key
        AND (change.id > coalesce(c.source_event_id,0) OR
          json_extract(change.payload_json,'$.action')='upsert' AND NOT EXISTS (
            SELECT 1 FROM events AS undid WHERE undid.kind='memory.undone' AND undid.room_id=change.room_id
              AND json_extract(undid.payload_json,'$.eventId')=change.id)))`).run(memoryProfileDocPrefix + "preference:");
}
