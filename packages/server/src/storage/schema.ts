export const candidateSchema = `
  CREATE TABLE IF NOT EXISTS memory_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    previous_json TEXT,
    target TEXT NOT NULL CHECK (target IN ('preference','facts')),
    key TEXT NOT NULL,
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
    room_id TEXT REFERENCES rooms(id) ON DELETE CASCADE,
    source_event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','dismissed'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS memory_candidate_origin ON memory_candidates(target,coalesce(workspace_id,''),key,content) WHERE state='pending';
  CREATE INDEX IF NOT EXISTS memory_candidates_pending ON memory_candidates(workspace_id, id) WHERE state='pending';
  CREATE INDEX IF NOT EXISTS memory_candidate_source ON memory_candidates(source_event_id);
`;

// 原始事件与待整理的事件号同一事务落库。只存引用，异常退出后从已提交的事件继续。
const taskSource = (e: string) => `CASE
  WHEN ${e}.kind IN ('work_proposed','technical_result','decision_requested','work_progress')
    THEN coalesce(json_extract(${e}.payload_json,'$.requestEventId'),json_extract(${e}.payload_json,'$.taskSourceEventId'))
  WHEN ${e}.kind='agent_assigned' AND json_extract(${e}.payload_json,'$.planItemKey') IS NOT NULL
    THEN json_extract(${e}.payload_json,'$.taskSourceEventId')
  WHEN ${e}.kind='agent_message' AND json_extract(${e}.payload_json,'$.sideDiscussion')=1
    AND json_extract(${e}.payload_json,'$.leadReply')=1
    AND json_extract(${e}.payload_json,'$.stopReason')='end_turn'
    AND json_extract(${e}.payload_json,'$.externalHistory') IS NULL
    THEN json_extract(${e}.payload_json,'$.requestEventId')
  WHEN ${e}.kind='human_message' AND (json_extract(${e}.payload_json,'$.cardId') IS NOT NULL
    OR json_extract(${e}.payload_json,'$.mode') IN ('steer','supplement'))
    THEN json_extract(${e}.payload_json,'$.taskSourceEventId')
  WHEN ${e}.kind IN ('paused','restart_detected','quota_exhausted') AND json_extract(${e}.payload_json,'$.sideDiscussion') IS NULL
    THEN coalesce(json_extract(${e}.payload_json,'$.taskSourceEventId'),
      (SELECT json_extract(task_state_json,'$.taskSourceEventId') FROM rooms WHERE id=${e}.room_id))
  END`;

export const backfillTaskMemory = `INSERT INTO task_memory_pending (event_id,task_event_id)
  SELECT e.id,${taskSource("e")} AS task FROM events e WHERE task IS NOT NULL AND task < e.id`;

export const schema = `
  CREATE TABLE IF NOT EXISTS operator_instructions (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    text TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('all', 'leads')),
    revision INTEGER NOT NULL
  );
  INSERT INTO operator_instructions (id, text, scope, revision) VALUES (1, '', 'all', 0) ON CONFLICT (id) DO NOTHING;
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    repo_root TEXT NOT NULL UNIQUE,
    default_branch TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    settings_json TEXT,
    deleted_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS workspace_projects (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    repo_root TEXT NOT NULL,
    name TEXT NOT NULL,
    default_branch TEXT NOT NULL,
    settings_json TEXT,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, repo_root)
  );
  CREATE INDEX IF NOT EXISTS workspace_projects_order ON workspace_projects(workspace_id, position);
  CREATE TABLE IF NOT EXISTS roles (
    id TEXT PRIMARY KEY NOT NULL,
    handle TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    avatar TEXT,
    isolate_host_plugins INTEGER,
    acp_command TEXT NOT NULL,
    acp_args_json TEXT NOT NULL,
    model TEXT,
    effort TEXT,
    speed_tier TEXT,
    role_prompt TEXT NOT NULL,
    routing_json TEXT,
    profile_version INTEGER NOT NULL,
    default_access TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    project_root TEXT,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    mandate_epoch INTEGER NOT NULL,
    state_revision INTEGER NOT NULL DEFAULT 0,
    task_branch TEXT,
    worktree_path TEXT,
    base_commit_sha TEXT,
    task_state_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER,
    UNIQUE (id, workspace_id)
  );
  CREATE TABLE IF NOT EXISTS operator_read_activity (
    room_id TEXT PRIMARY KEY NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    event_id INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS operator_team_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    team_json TEXT,
    revision INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO operator_team_state (id, team_json, revision) VALUES (1, NULL, 0) ON CONFLICT (id) DO NOTHING;
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    actor_type TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    mandate_epoch INTEGER NOT NULL,
    content_text TEXT,
    payload_json TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (room_id, seq),
    UNIQUE (room_id, id),
    FOREIGN KEY (room_id, workspace_id) REFERENCES rooms(id, workspace_id)
  );
  CREATE INDEX IF NOT EXISTS work_timeline ON events(room_id, json_extract(payload_json,'$.taskSourceEventId'), id)
    WHERE kind IN ('human_message','decision_requested','work_proposed','agent_assigned','work_inputs_bound','work_progress',
      'agent_artifact','test_result','work_audit','technical_result','commit_created','briefing');
  CREATE INDEX IF NOT EXISTS work_plan_history ON events(room_id,json_extract(payload_json,'$.taskSourceEventId'),id)
    WHERE kind IN ('agent_assigned','work_inputs_bound') AND json_extract(payload_json,'$.planItemKey') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS direct_context_request ON events(room_id,json_extract(payload_json,'$.requestEventId'),id)
    WHERE kind='context_prepared' AND json_extract(payload_json,'$.tier')='direct' AND json_extract(payload_json,'$.access')='readonly';
  CREATE INDEX IF NOT EXISTS direct_edit_request ON events(room_id,json_extract(payload_json,'$.requestEventId'),id)
    WHERE kind='context_prepared' AND json_extract(payload_json,'$.tier')='direct' AND json_extract(payload_json,'$.access')='edit';
  CREATE INDEX IF NOT EXISTS direct_replies ON events(room_id,actor_id,json_extract(payload_json,'$.requestEventId'),id)
    WHERE kind='agent_message' AND json_extract(payload_json,'$.sideDiscussion')=1;
  CREATE INDEX IF NOT EXISTS restricted_replies ON events(room_id,id)
    WHERE kind='agent_message' AND json_extract(payload_json,'$.externalHistory')=1;
  CREATE INDEX IF NOT EXISTS handoff_selections ON events(room_id,json_extract(payload_json,'$.handoff.replyEventId'))
    WHERE kind='human_message' AND json_extract(payload_json,'$.handoff.replyEventId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS handoff_requests ON events(room_id,id)
    WHERE kind='human_message' AND json_extract(payload_json,'$.handoff') IS NOT NULL;
  CREATE TABLE IF NOT EXISTS task_memory_pending (
    event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
    task_event_id INTEGER NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS task_memory_event AFTER INSERT ON events BEGIN
    INSERT INTO task_memory_pending (event_id,task_event_id)
      SELECT new.id,task FROM (SELECT ${taskSource("new")} AS task) WHERE task IS NOT NULL AND task < new.id;
  END;
  CREATE TABLE IF NOT EXISTS task_memories (
    task_event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
    source_event_id INTEGER NOT NULL UNIQUE REFERENCES events(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    detail_json TEXT NOT NULL,
    dependencies_json TEXT NOT NULL,
    excluded INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS task_memory_recent ON task_memories(workspace_id,source_event_id DESC);
  CREATE VIRTUAL TABLE IF NOT EXISTS task_memory_fts USING fts5(title,indexed_text,tokenize='unicode61');
  CREATE TRIGGER IF NOT EXISTS task_memory_title AFTER UPDATE OF title ON rooms WHEN old.title<>new.title BEGIN
    UPDATE task_memory_fts SET title=search_text(new.title) WHERE rowid IN (SELECT task_event_id FROM task_memories WHERE room_id=new.id);
  END;
  CREATE TRIGGER IF NOT EXISTS task_memory_delete AFTER DELETE ON task_memories BEGIN
    DELETE FROM task_memory_fts WHERE rowid=old.task_event_id;
  END;
  CREATE INDEX IF NOT EXISTS stopped_dialogues ON events(room_id,id)
    WHERE kind='stopped' AND json_extract(payload_json,'$.beforePrompt')=1;
  DROP INDEX IF EXISTS agent_history_by_role;
  CREATE INDEX IF NOT EXISTS agent_history_cover ON events(room_id, actor_id, id, kind, created_at)
    WHERE kind IN ('agent_message', 'agent_assigned', 'agent_artifact', 'tool_denied');
  CREATE INDEX IF NOT EXISTS room_proposals ON events(room_id, id) WHERE kind='work_proposed';
  CREATE INDEX IF NOT EXISTS explicit_dialogue_replies ON events(room_id,actor_id,id)
    WHERE kind='agent_message' AND json_extract(payload_json,'$.sideDiscussion')=1
      AND json_extract(payload_json,'$.requestEventId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS latest_role_config ON events(actor_id, id DESC) WHERE kind='agent_message';
  CREATE INDEX IF NOT EXISTS agent_history_system ON events(room_id, kind, id)
    WHERE kind IN ('agent_silent', 'test_result');
  CREATE INDEX IF NOT EXISTS memory_update_sources ON events(json_extract(payload_json, '$.entryId'), id DESC)
    WHERE kind = 'memory.updated';
  CREATE INDEX IF NOT EXISTS memory_undo_sources ON events(room_id, json_extract(payload_json, '$.eventId'))
    WHERE kind = 'memory.undone';
  CREATE INDEX IF NOT EXISTS decision_answers ON events(room_id, json_extract(payload_json, '$.cardId'))
    WHERE kind = 'human_message' AND json_extract(payload_json, '$.cardId') IS NOT NULL;
  CREATE TABLE IF NOT EXISTS room_requests (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    response_json TEXT NOT NULL,
    PRIMARY KEY (room_id, request_id)
  ) WITHOUT ROWID;
  ${candidateSchema}
  CREATE INDEX IF NOT EXISTS memory_confirmed_source ON events(json_extract(payload_json,'$.sourceEventId'))
    WHERE kind='memory.confirmed';
  CREATE INDEX IF NOT EXISTS memory_updated_source ON events(json_extract(payload_json,'$.provenance.sourceEventId'))
    WHERE kind='memory.updated';
  CREATE TABLE IF NOT EXISTS room_message_queue (
    position INTEGER PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    id TEXT NOT NULL UNIQUE,
    text TEXT NOT NULL,
    role_ids_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    input_json TEXT NOT NULL,
    image_bytes INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS room_message_queue_order ON room_message_queue(room_id, position);
  CREATE TABLE IF NOT EXISTS diff_review_notes (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    version TEXT NOT NULL,
    head TEXT NOT NULL,
    tree TEXT NOT NULL,
    task_branch TEXT NOT NULL,
    anchor_json TEXT NOT NULL,
    body TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    dispatch_event_id INTEGER,
    remediation_head TEXT,
    unchanged INTEGER NOT NULL DEFAULT 0,
    resolved_head TEXT,
    PRIMARY KEY (room_id, id),
    UNIQUE (room_id, version, anchor_json)
  );
  CREATE INDEX IF NOT EXISTS diff_review_dispatch ON diff_review_notes(room_id, dispatch_event_id)
    WHERE dispatch_event_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS room_role_sessions (
    room_id TEXT NOT NULL REFERENCES rooms(id),
    role_id TEXT NOT NULL REFERENCES roles(id),
    acp_session_id TEXT,
    cwd TEXT,
    profile_version INTEGER NOT NULL,
    override_json TEXT,
    last_seen_event_id INTEGER,
    routing_context TEXT,
    session_status TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, role_id),
    FOREIGN KEY (room_id, last_seen_event_id) REFERENCES events(room_id, id)
  );
  CREATE TABLE IF NOT EXISTS room_dialogue_sessions (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    checkpoint_json TEXT NOT NULL,
    PRIMARY KEY (room_id, role_id)
  );
  CREATE TABLE IF NOT EXISTS worker_attempts (
    turn_id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    outcome TEXT,
    failure_kind TEXT,
    duration_ms INTEGER,
    test_json TEXT,
    merge_conflict INTEGER NOT NULL DEFAULT 0,
    rework_of TEXT,
    execution_json TEXT,
    task_source_event_id INTEGER,
    FOREIGN KEY (room_id, workspace_id) REFERENCES rooms(id, workspace_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS worker_attempts_role ON worker_attempts(workspace_id, role_id, node_id, started_at DESC);
  CREATE INDEX IF NOT EXISTS worker_attempts_node ON worker_attempts(room_id, node_id);
  CREATE TABLE IF NOT EXISTS worker_experience (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    note TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    source_json TEXT,
    PRIMARY KEY (workspace_id, role_id)
  );
  CREATE TABLE IF NOT EXISTS knowledge_docs (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    room_id TEXT,
    scope TEXT NOT NULL CHECK (
      (scope = 'global' AND workspace_id = '__global__' AND room_id IS NULL) OR
      (scope = 'workspace' AND workspace_id <> '__global__' AND room_id IS NULL) OR
      (scope = 'room' AND workspace_id <> '__global__' AND room_id IS NOT NULL)
    ),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    tags_json TEXT NOT NULL,
    source_path TEXT,
    import_root TEXT CHECK (import_root IS NULL OR source_path IS NOT NULL),
    content_hash TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER,
    UNIQUE (scope, workspace_id, source_path),
    FOREIGN KEY (room_id, workspace_id) REFERENCES rooms(id, workspace_id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS memory_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    room_id TEXT,
    source_event_id INTEGER CHECK (source_event_id IS NULL OR room_id IS NOT NULL),
    source_kind TEXT NOT NULL CHECK (source_kind IN ('plan', 'experiment', 'audit', 'conclusion', 'imported')),
    title TEXT NOT NULL,
    raw_text TEXT NOT NULL,
    indexed_text TEXT NOT NULL,
    file_refs_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (workspace_id, source_event_id, source_kind),
    FOREIGN KEY (room_id, workspace_id) REFERENCES rooms(id, workspace_id),
    FOREIGN KEY (room_id, source_event_id) REFERENCES events(room_id, id)
  );
  CREATE TABLE IF NOT EXISTS memory_vectors (
    kind TEXT NOT NULL CHECK (kind IN ('item','event')),
    source_id INTEGER NOT NULL,
    model TEXT NOT NULL,
    digest TEXT NOT NULL,
    dimensions INTEGER NOT NULL,
    embedding BLOB NOT NULL,
    PRIMARY KEY(kind,source_id)
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS memory_vector_remove AFTER DELETE ON memory_items BEGIN
    DELETE FROM memory_vectors WHERE kind='item' AND source_id=old.id;
  END;
  CREATE TRIGGER IF NOT EXISTS memory_vector_change AFTER UPDATE OF title,raw_text ON memory_items
    WHEN new.title IS NOT old.title OR new.raw_text IS NOT old.raw_text BEGIN
    DELETE FROM memory_vectors WHERE kind='item' AND source_id=old.id;
  END;
  CREATE TRIGGER IF NOT EXISTS event_vector_remove AFTER DELETE ON events BEGIN
    DELETE FROM memory_vectors WHERE kind='event' AND source_id=old.id;
  END;
  CREATE TRIGGER IF NOT EXISTS supersede_history AFTER INSERT ON events WHEN new.kind='memory.updated' BEGIN
    DELETE FROM memory_vectors WHERE kind='event' AND source_id=json_extract(new.payload_json,'$.provenance.sourceEventId');
    DELETE FROM memory_vectors WHERE kind='event' AND source_id IN (
      SELECT id FROM events WHERE room_id=new.room_id AND kind='agent_message'
        AND json_extract(payload_json,'$.requestEventId')=json_extract(new.payload_json,'$.provenance.sourceEventId')
    );
  END;
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    indexed_text, content='memory_items', content_rowid='id', tokenize='unicode61'
  );
  CREATE TRIGGER IF NOT EXISTS memory_fts_insert AFTER INSERT ON memory_items BEGIN
    INSERT INTO memory_fts (rowid, indexed_text) VALUES (new.id, new.indexed_text);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_fts_update AFTER UPDATE OF indexed_text ON memory_items BEGIN
    INSERT INTO memory_fts (memory_fts, rowid, indexed_text) VALUES ('delete', old.id, old.indexed_text);
    INSERT INTO memory_fts (rowid, indexed_text) VALUES (new.id, new.indexed_text);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_fts_delete AFTER DELETE ON memory_items BEGIN
    INSERT INTO memory_fts (memory_fts, rowid, indexed_text) VALUES ('delete', old.id, old.indexed_text);
  END;
  CREATE TABLE IF NOT EXISTS room_external_sessions (
    room_id TEXT PRIMARY KEY NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL DEFAULT 0,
    snapshot_json TEXT NOT NULL
  );
`;

// Add these columns in place so FTS5's external-content rowids remain stable.
export const memoryItemColumns: Readonly<Record<string, string>> = {
  scope: `TEXT NOT NULL DEFAULT 'workspace' CHECK (
    (scope = 'global' AND workspace_id = '__global__' AND room_id IS NULL) OR
    (scope = 'workspace' AND workspace_id <> '__global__') OR
    (scope = 'room' AND workspace_id <> '__global__' AND room_id IS NOT NULL)
  )`,
  doc_id: "TEXT REFERENCES knowledge_docs(id) ON DELETE CASCADE",
  section_path: "TEXT",
  section_order: "INTEGER",
  summary: "TEXT",
};

export const knowledgeIndexes = `
  CREATE INDEX IF NOT EXISTS knowledge_docs_scope ON knowledge_docs(scope, workspace_id, room_id, updated_at DESC, id);
  CREATE INDEX IF NOT EXISTS knowledge_docs_import_root ON knowledge_docs(scope, workspace_id, import_root);
  CREATE INDEX IF NOT EXISTS knowledge_docs_room ON knowledge_docs(room_id) WHERE room_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS memory_items_doc_order ON memory_items(doc_id, section_order) WHERE doc_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS memory_items_room ON memory_items(room_id) WHERE room_id IS NOT NULL;
`;

const searchableMessage = (row: string) => `${row}.kind IN ('human_message', 'agent_message') AND ${row}.content_text <> ''`;

export const roomSearchSchema = `
  CREATE INDEX IF NOT EXISTS rooms_by_workspace ON rooms(workspace_id, archived_at, created_at, id);
  CREATE TABLE IF NOT EXISTS room_search_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    event_id INTEGER UNIQUE REFERENCES events(id) ON DELETE CASCADE,
    workspace_token TEXT NOT NULL,
    indexed_text TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS room_search_by_room ON room_search_entries(room_id);
  CREATE UNIQUE INDEX IF NOT EXISTS room_search_title ON room_search_entries(room_id) WHERE event_id IS NULL;
  CREATE VIRTUAL TABLE IF NOT EXISTS room_search_fts USING fts5(
    workspace_token, indexed_text, content='room_search_entries', content_rowid='id', tokenize='unicode61'
  );
  CREATE TRIGGER IF NOT EXISTS room_search_insert AFTER INSERT ON room_search_entries BEGIN
    INSERT INTO room_search_fts (rowid, workspace_token, indexed_text) VALUES (new.id, new.workspace_token, new.indexed_text);
  END;
  CREATE TRIGGER IF NOT EXISTS room_search_update AFTER UPDATE OF indexed_text ON room_search_entries BEGIN
    INSERT INTO room_search_fts (room_search_fts, rowid, workspace_token, indexed_text)
      VALUES ('delete', old.id, old.workspace_token, old.indexed_text);
    INSERT INTO room_search_fts (rowid, workspace_token, indexed_text) VALUES (new.id, new.workspace_token, new.indexed_text);
  END;
  CREATE TRIGGER IF NOT EXISTS room_search_delete AFTER DELETE ON room_search_entries BEGIN
    INSERT INTO room_search_fts (room_search_fts, rowid, workspace_token, indexed_text)
      VALUES ('delete', old.id, old.workspace_token, old.indexed_text);
  END;
  CREATE TRIGGER IF NOT EXISTS room_search_add_title AFTER INSERT ON rooms BEGIN
    INSERT INTO room_search_entries (room_id, workspace_token, indexed_text)
      VALUES (new.id, hex(new.workspace_id), search_text(new.title));
  END;
  CREATE TRIGGER IF NOT EXISTS room_search_rename AFTER UPDATE OF title ON rooms WHEN new.title IS NOT old.title BEGIN
    UPDATE room_search_entries SET indexed_text = search_text(new.title) WHERE room_id = new.id AND event_id IS NULL;
  END;
  CREATE TRIGGER IF NOT EXISTS room_search_add_message AFTER INSERT ON events WHEN ${searchableMessage("new")} BEGIN
    INSERT INTO room_search_entries (room_id, event_id, workspace_token, indexed_text)
      VALUES (new.room_id, new.id, hex(new.workspace_id), search_text(new.content_text));
  END;
`;

export const backfillRoomSearch = `
  INSERT INTO room_search_entries (room_id, workspace_token, indexed_text)
    SELECT id, hex(workspace_id), search_text(title) FROM rooms ORDER BY created_at, id;
  INSERT INTO room_search_entries (room_id, event_id, workspace_token, indexed_text)
    SELECT room_id, id, hex(workspace_id), search_text(content_text) FROM events WHERE ${searchableMessage("events")} ORDER BY id;
`;
