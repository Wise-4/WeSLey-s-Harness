export const schema = `
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    repo_root TEXT NOT NULL UNIQUE,
    default_branch TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    settings_json TEXT
  );
  CREATE TABLE IF NOT EXISTS workspace_tool_grants (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    grant_key TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, grant_key)
  );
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
    profile_version INTEGER NOT NULL,
    default_access TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    mandate_epoch INTEGER NOT NULL,
    active_plan_version INTEGER NOT NULL,
    task_branch TEXT,
    worktree_path TEXT,
    base_commit_sha TEXT,
    task_state_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (id, workspace_id)
  );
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
  CREATE TABLE IF NOT EXISTS room_role_sessions (
    room_id TEXT NOT NULL REFERENCES rooms(id),
    role_id TEXT NOT NULL REFERENCES roles(id),
    acp_session_id TEXT,
    cwd TEXT,
    profile_version INTEGER NOT NULL,
    override_json TEXT,
    last_seen_event_id INTEGER,
    session_status TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, role_id),
    FOREIGN KEY (room_id, last_seen_event_id) REFERENCES events(room_id, id)
  );
  CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY NOT NULL,
    room_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    source_event_id INTEGER NOT NULL,
    summary_md TEXT NOT NULL,
    constraints_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'superseded')),
    created_at INTEGER NOT NULL,
    UNIQUE (room_id, version),
    FOREIGN KEY (room_id, source_event_id) REFERENCES events(room_id, id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS plans_active_room ON plans(room_id) WHERE status = 'active';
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
