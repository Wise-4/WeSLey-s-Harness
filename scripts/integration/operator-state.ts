import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { HttpError } from "../../packages/server/src/errors.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { Store } from "../../packages/server/src/storage/store.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";
import type { OperatorState, OperatorStateChange, RoleProfile, TeamConfig, WsEnvelope } from "../../packages/shared/src/index.js";

async function api<T = unknown>(base: string, method: string, path: string, body?: unknown, status = 200): Promise<T> {
  const response = await fetch(base + "/api" + path, {
    method, headers: { "Content-Type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${path}: ${text}`);
  return JSON.parse(text) as T;
}

function role(id: string, handle: string): RoleProfile {
  return { id, handle, displayName: handle, acpCommand: process.execPath, acpArgs: [], rolePrompt: "", profileVersion: 1, defaultAccess: "discuss" };
}

const run = promisify(execFile);

async function seedWorkspace(store: Store, root: string, id: string, createdAt = 1) {
  const repoRoot = join(root, "repo-" + id);
  await mkdir(repoRoot, { recursive: true });
  await run("git", ["init", "--initial-branch=main", "--template=", repoRoot]);
  await run("git", ["-C", repoRoot, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial"]);
  store.workspaces.putWorkspace({ id, name: id, repoRoot, defaultBranch: "main", createdAt });
}

async function verifyLegacyUpgrade(root: string) {
  const dir = join(root, "legacy");
  await mkdir(dir, { recursive: true });
  const dbPath = join(dir, "data.sqlite");
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.exec(`
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, repo_root TEXT NOT NULL UNIQUE, default_branch TEXT NOT NULL,
        created_at INTEGER NOT NULL, settings_json TEXT, deleted_at INTEGER
      );
      CREATE TABLE roles (
        id TEXT PRIMARY KEY NOT NULL, handle TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, avatar TEXT,
        isolate_host_plugins INTEGER, acp_command TEXT NOT NULL, acp_args_json TEXT NOT NULL, model TEXT, effort TEXT,
        speed_tier TEXT, role_prompt TEXT NOT NULL, routing_json TEXT, profile_version INTEGER NOT NULL,
        default_access TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE rooms (
        id TEXT PRIMARY KEY NOT NULL, workspace_id TEXT NOT NULL REFERENCES workspaces(id), project_root TEXT,
        title TEXT NOT NULL, status TEXT NOT NULL, mandate_epoch INTEGER NOT NULL, task_branch TEXT, worktree_path TEXT,
        base_commit_sha TEXT, task_state_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        archived_at INTEGER, UNIQUE (id, workspace_id)
      );
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, workspace_id TEXT NOT NULL, seq INTEGER NOT NULL,
        kind TEXT NOT NULL, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, mandate_epoch INTEGER NOT NULL,
        content_text TEXT, payload_json TEXT, created_at INTEGER NOT NULL, UNIQUE (room_id, seq), UNIQUE (room_id, id),
        FOREIGN KEY (room_id, workspace_id) REFERENCES rooms(id, workspace_id)
      );
      INSERT INTO workspaces (id, name, repo_root, default_branch, created_at) VALUES ('ws-legacy', 'Legacy', '/tmp/legacy', 'main', 1);
      INSERT INTO roles (id, handle, display_name, acp_command, acp_args_json, role_prompt, profile_version, default_access, updated_at)
        VALUES ('role-astra', 'astra', 'Astra', 'node', '[]', '', 1, 'discuss', 1);
      INSERT INTO rooms (id, workspace_id, project_root, title, status, mandate_epoch, task_state_json, created_at, updated_at)
        VALUES ('room-legacy', 'ws-legacy', '/tmp/legacy', 'Legacy room', 'idle', 0,
          '{"roomId":"room-legacy","mandateEpoch":0,"inboxGroup":"idle"}', 1, 1),
               ('room-neon', 'ws-legacy', '/tmp/legacy', 'Legacy neon room', 'coding', 0,
          '{"roomId":"room-neon","mandateEpoch":0,"inboxGroup":"idle","organization":{"flowVersion":9,"request":"legacy","phase":"neon","resumePhase":"neon","revisionCount":0,"nodes":[]}}', 2, 2),
               ('room-neon-resume', 'ws-legacy', '/tmp/legacy', 'Legacy neon resume', 'awaiting_approval', 0,
          '{"roomId":"room-neon-resume","mandateEpoch":0,"inboxGroup":"decision","organization":{"flowVersion":9,"request":"legacy resume","phase":"decision","resumePhase":"neon","revisionCount":0,"nodes":[]},"mainline":{"revision":1,"constraints":[],"reviews":[],"updatedAt":2,"authorization":{"requestEventId":1,"taskSourceEventId":1,"proposalEventId":1,"selectedOptionId":"A","status":"active","createdAt":2}}}', 3, 3);
      INSERT INTO events (id, room_id, workspace_id, seq, kind, actor_type, actor_id, mandate_epoch, content_text, created_at)
        VALUES (1, 'room-legacy', 'ws-legacy', 1, 'human_message', 'human', 'operator', 0, 'hello', 1),
               (2, 'room-legacy', 'ws-legacy', 2, 'agent_message', 'agent', 'role-astra', 0, 'visible', 2);
    `);
  } finally { legacy.close(); }

  let store = new Store(dbPath);
  try {
    assert.equal(store.rooms.getRoom("room-legacy")?.title, "Legacy room");
    assert.equal(store.roomEvents.roomEventPage("room-legacy", undefined, 10).events.length, 2);
    assert.deepEqual(store.operatorState.snapshot(), { readActivity: {}, defaultTeam: null, teamRevision: 0 });
    assert.equal(store.operatorState.isVisibleActivity("room-legacy", 2), true);
    assert.equal(store.operatorState.isVisibleActivity("room-legacy", 1), false);
    assert.deepEqual(store.operatorState.mergeReadActivity({ "room-legacy": 2 }, Date.now()), { "room-legacy": 2 });
    const neon = store.rooms.getRoom("room-neon");
    assert.equal(neon?.status, "idle");
    assert.equal(neon?.taskState.organization?.phase, "done");
    assert.equal(neon?.taskState.organization?.resumePhase, undefined);
    assert.equal(neon?.taskState.mandateEpoch, 1);
    assert.equal(neon?.stateRevision, 1);
    const neonResume = store.rooms.getRoom("room-neon-resume");
    assert.equal(neonResume?.status, "awaiting_approval");
    assert.equal(neonResume?.taskState.organization?.resumePhase, "astra");
    assert.equal(neonResume?.stateRevision, 1);
  } finally { store.close(); }

  store = new Store(dbPath);
  try {
    assert.deepEqual(store.operatorState.snapshot(), { readActivity: { "room-legacy": 2 }, defaultTeam: null, teamRevision: 0 });
    assert.equal(store.rooms.getRoom("room-legacy")?.title, "Legacy room");
    assert.equal(store.rooms.getRoom("room-neon")?.stateRevision, 1, "repeated migration must not bump state revision");
    assert.equal(store.rooms.getRoom("room-neon-resume")?.stateRevision, 1, "repeated migration must not bump state revision");
  } finally { store.close(); }

  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const roomFields = raw.prepare("PRAGMA table_info(rooms)").all() as Array<{ name: string; notnull: number; dflt_value: unknown }>;
    const stateRevision = roomFields.find(({ name }) => name === "state_revision");
    assert(stateRevision && stateRevision.notnull === 1 && String(stateRevision.dflt_value) === "0");
    const legacyRevision = raw.prepare("SELECT state_revision AS revision FROM rooms WHERE id = 'room-legacy'").get() as { revision: number } | undefined;
    assert.equal(legacyRevision?.revision, 0);
    const neonRevision = raw.prepare("SELECT state_revision AS revision FROM rooms WHERE id = 'room-neon'").get() as { revision: number } | undefined;
    assert.equal(neonRevision?.revision, 1);
    const tables = (raw.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'
      AND name IN ('operator_read_activity', 'operator_team_state')`).all() as Array<{ name: string }>).map(({ name }) => name).sort();
    assert.deepEqual(tables, ["operator_read_activity", "operator_team_state"]);
  } finally { raw.close(); }
}

async function verifyHttp(root: string) {
  const dir = join(root, "http");
  const dataDir = join(dir, "data");
  await mkdir(dataDir, { recursive: true });
  const store = new Store(join(dataDir, "data.sqlite"));
  const at = Date.now();
  await seedWorkspace(store, dir, "ws", at);
  for (const [id, handle] of [["astra", "astra"], ["neon", "neon"], ["worker", "worker"], ["extra", "extra"]]) {
    store.roles.putRole(role(id!, handle!));
  }
  const team = (overrides: Partial<TeamConfig> = {}): TeamConfig => ({
    astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 10, ...overrides,
  });
  const addRoom = (id: string, title: string, roomTeam: TeamConfig) => {
    store.rooms.createRoom({ id, workspaceId: "ws", projectRoot: join(dir, "repo-ws"), title, status: "idle",
      createdAt: at, updatedAt: at, archivedAt: null, taskState: { roomId: id, mandateEpoch: 0, inboxGroup: "idle", team: roomTeam } });
    return store.rooms.getRoom(id)!;
  };
  const roomA = addRoom("room-a", "Room A", team());
  const roomB = addRoom("room-b", "Room B", team());
  const roomOld = addRoom("room-old", "Old room", team({ maxConcurrency: 3 }));
  const addEvent = (room: typeof roomA, kind: "human_message" | "agent_message" | "briefing" | "decision_requested", payload?: unknown) =>
    store.roomEvents.appendEvent(room, { kind, actorType: kind === "human_message" ? "human" : "agent",
      actorId: kind === "human_message" ? "operator" : "astra", contentText: kind, ...(payload !== undefined && { payload }) });
  const aHuman = addEvent(roomA, "human_message");
  const aProgress = addEvent(roomA, "agent_message", { audience: "progress" });
  const aActivity1 = addEvent(roomA, "agent_message");
  const aActivity2 = addEvent(roomA, "briefing");
  const bActivity = addEvent(roomB, "decision_requested");
  store.close();

  let daemon = await startDaemon(dataDir, 0);
  try {
    assert.deepEqual(await api<OperatorState>(daemon.url, "GET", "/operator-state"), { readActivity: {}, defaultTeam: null, teamRevision: 0 });
    const firstRead = await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", {
      readActivity: { [roomA.id]: aActivity1.id, [roomB.id]: bActivity.id },
    });
    assert.deepEqual(firstRead, { readActivity: { [roomA.id]: aActivity1.id, [roomB.id]: bActivity.id }, defaultTeam: null, teamRevision: 0 });
    for (const invalid of [
      { [roomA.id]: aHuman.id }, { [roomA.id]: aProgress.id }, { [roomA.id]: bActivity.id },
      { [roomA.id]: 999_999 }, { "missing-room": 1 },
    ]) {
      await api(daemon.url, "PATCH", "/operator-state", { readActivity: invalid }, 400);
    }
    assert.deepEqual((await api<OperatorState>(daemon.url, "GET", "/operator-state")).readActivity,
      { [roomA.id]: aActivity1.id, [roomB.id]: bActivity.id });
    assert.deepEqual(await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", {
      readActivity: { [roomA.id]: aActivity1.id, [roomB.id]: bActivity.id },
    }), { readActivity: {}, defaultTeam: null, teamRevision: 0 });
    const advanced = await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", {
      readActivity: { [roomA.id]: aActivity2.id, [roomB.id]: bActivity.id },
    });
    assert.deepEqual(advanced.readActivity, { [roomA.id]: aActivity2.id });
    assert.deepEqual((await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", {
      readActivity: { [roomA.id]: aActivity1.id },
    })).readActivity, {});
    assert.equal((await api<OperatorState>(daemon.url, "GET", "/operator-state")).readActivity[roomA.id], aActivity2.id);

    const defaultTeam: TeamConfig = { neonRoleId: "neon", astraRoleId: "astra", subagentRoleIds: ["worker"], maxConcurrency: 5 };
    assert.deepEqual(await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", {
      defaultTeam, expectedTeamRevision: 0,
    }), { readActivity: {}, defaultTeam, teamRevision: 1 });
    await api(daemon.url, "PATCH", "/operator-state", { defaultTeam: { ...defaultTeam, maxConcurrency: 6 }, expectedTeamRevision: 0 }, 409);
    await api(daemon.url, "PATCH", "/operator-state", { defaultTeam }, 400);
    assert.deepEqual(await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", {
      defaultTeam, expectedTeamRevision: 1,
    }), { readActivity: {}, defaultTeam, teamRevision: 1 });
    const updatedTeam: TeamConfig = { ...defaultTeam, maxConcurrency: 6 };
    assert.deepEqual(await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", {
      defaultTeam: updatedTeam, expectedTeamRevision: 1,
    }), { readActivity: {}, defaultTeam: updatedTeam, teamRevision: 2 });
    await api(daemon.url, "PATCH", "/operator-state", { defaultTeam: { ...updatedTeam, neonRoleId: "astra" }, expectedTeamRevision: 2 }, 400);
    await api(daemon.url, "PATCH", "/operator-state", { defaultTeam: { ...updatedTeam, subagentRoleIds: ["worker", "worker"] }, expectedTeamRevision: 2 }, 400);
    await api(daemon.url, "PATCH", "/operator-state", { defaultTeam: { ...updatedTeam, maxConcurrency: 0 }, expectedTeamRevision: 2 }, 400);
    await api(daemon.url, "PATCH", "/operator-state", { defaultTeam: { ...updatedTeam, astraRoleId: "missing-role" }, expectedTeamRevision: 2 }, 404);

    const created = await api<{ id: string; taskState: { team?: TeamConfig } }>(daemon.url, "POST", "/workspaces/ws/rooms", { title: "New room" }, 201);
    assert.deepEqual(created.taskState.team, updatedTeam);
    assert.deepEqual((await api<{ taskState: { team?: TeamConfig } }>(daemon.url, "GET", `/rooms/${roomOld.id}?includeDiff=false`)).taskState.team,
      team({ maxConcurrency: 3 }));
    const changedTeam: TeamConfig = { ...updatedTeam, maxConcurrency: 7 };
    await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", { defaultTeam: changedTeam, expectedTeamRevision: 2 });
    assert.deepEqual((await api<{ taskState: { team?: TeamConfig } }>(daemon.url, "GET", `/rooms/${created.id}?includeDiff=false`)).taskState.team, updatedTeam);

    const beforeRestart = await api<OperatorState>(daemon.url, "GET", "/operator-state");
    assert.deepEqual(beforeRestart, {
      readActivity: { [roomA.id]: aActivity2.id, [roomB.id]: bActivity.id }, defaultTeam: changedTeam, teamRevision: 3,
    });
    await daemon.close();
    daemon = await startDaemon(dataDir, 0);
    assert.deepEqual(await api<OperatorState>(daemon.url, "GET", "/operator-state"), beforeRestart);
    await api(daemon.url, "DELETE", `/rooms/${roomB.id}`);
    assert.deepEqual((await api<OperatorState>(daemon.url, "GET", "/operator-state")).readActivity, { [roomA.id]: aActivity2.id });
  } finally { await daemon.close(); }
}

async function verifySoftDeletedActivity(root: string) {
  const dir = join(root, "soft-delete");
  const dataDir = join(dir, "data");
  await mkdir(dataDir, { recursive: true });
  const store = new Store(join(dataDir, "data.sqlite"));
  const now = Date.now();
  await seedWorkspace(store, dir, "ws-soft", now);
  store.rooms.createRoom({ id: "room-soft", workspaceId: "ws-soft", projectRoot: join(dir, "repo-ws-soft"),
    title: "Soft deleted workspace room", status: "idle", createdAt: now, updatedAt: now, archivedAt: null,
    taskState: { roomId: "room-soft", mandateEpoch: 0, inboxGroup: "idle" } });
  const room = store.rooms.getRoom("room-soft")!;
  const first = store.roomEvents.appendEvent(room, { kind: "agent_message", actorType: "agent", actorId: "astra", contentText: "one" });
  const second = store.roomEvents.appendEvent(room, { kind: "agent_message", actorType: "agent", actorId: "astra", contentText: "two" });
  assert.deepEqual(store.operatorState.mergeReadActivity({ "room-soft": first.id }, now), { "room-soft": first.id });
  store.workspaces.setWorkspaceDeleted("ws-soft", now + 1);
  assert.equal(store.operatorState.roomExists("room-soft"), false);
  assert.deepEqual(store.operatorState.mergeReadActivity({ "room-soft": second.id }, now + 2), {});
  assert.deepEqual(store.operatorState.snapshot().readActivity, { "room-soft": first.id });
  store.workspaces.setWorkspaceDeleted("ws-soft", null);
  store.close();

  const daemon = await startDaemon(dataDir, 0);
  try {
    assert.deepEqual((await api<OperatorState>(daemon.url, "GET", "/operator-state")).readActivity, { "room-soft": first.id });
    await api(daemon.url, "DELETE", "/workspaces/ws-soft", 200);
    await api(daemon.url, "PATCH", "/operator-state", { readActivity: { "room-soft": second.id } }, 400);
    assert.deepEqual((await api<OperatorState>(daemon.url, "GET", "/operator-state")).readActivity, { "room-soft": first.id });
    await api(daemon.url, "POST", "/workspaces/ws-soft/restore", 200);
    const advanced = await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", { readActivity: { "room-soft": second.id } });
    assert.deepEqual(advanced.readActivity, { "room-soft": second.id });
    assert.deepEqual((await api<OperatorState>(daemon.url, "GET", "/operator-state")).readActivity, { "room-soft": second.id });
  } finally { await daemon.close(); }
}

async function verifyRoleDeletion(root: string) {
  const dir = join(root, "roles");
  const dataDir = join(dir, "data");
  await mkdir(dataDir, { recursive: true });
  const store = new Store(join(dataDir, "data.sqlite"));
  await seedWorkspace(store, dir, "ws");
  for (const [id, handle] of [["astra", "astra"], ["neon", "neon"], ["worker", "worker"]]) store.roles.putRole(role(id!, handle!));
  store.close();
  const daemon = await startDaemon(dataDir, 0);
  try {
    await api(daemon.url, "PATCH", "/operator-state", {
      defaultTeam: { neonRoleId: "neon", astraRoleId: "astra", subagentRoleIds: ["worker"], maxConcurrency: 4 }, expectedTeamRevision: 0,
    });
    await api(daemon.url, "DELETE", "/roles/neon");
    assert.deepEqual(await api<OperatorState>(daemon.url, "GET", "/operator-state"),
      { readActivity: {}, defaultTeam: { astraRoleId: "astra", subagentRoleIds: ["worker"], maxConcurrency: 4 }, teamRevision: 2 });
    await api(daemon.url, "DELETE", "/roles/worker");
    assert.deepEqual(await api<OperatorState>(daemon.url, "GET", "/operator-state"),
      { readActivity: {}, defaultTeam: { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 4 }, teamRevision: 3 });
    const room = await api<{ id: string; taskState: { team?: TeamConfig } }>(daemon.url, "POST", "/workspaces/ws/rooms", { title: "Pruned team room" }, 201);
    assert.deepEqual(room.taskState.team, { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 4 });
    await api(daemon.url, "DELETE", `/rooms/${room.id}`);
    await api(daemon.url, "DELETE", "/roles/astra");
    assert.deepEqual(await api<OperatorState>(daemon.url, "GET", "/operator-state"),
      { readActivity: {}, defaultTeam: null, teamRevision: 4 });
    const noRolesRoom = await api<{ taskState: { team?: TeamConfig } }>(daemon.url, "POST", "/workspaces/ws/rooms", { title: "No roles room" }, 201);
    assert.equal(noRolesRoom.taskState.team, undefined);
    await api(daemon.url, "POST", "/roles", { handle: "astra", displayName: "Astra 2", acpCommand: process.execPath, acpArgs: [], rolePrompt: "" }, 201);
    const fallback = await api<{ taskState: { team?: TeamConfig } }>(daemon.url, "POST", "/workspaces/ws/rooms", { title: "Fallback room" }, 201);
    assert.equal(fallback.taskState.team?.maxConcurrency, 10);
    assert(fallback.taskState.team?.astraRoleId);
  } finally { await daemon.close(); }
}

async function verifyLegacyImport(root: string) {
  const dir = join(root, "import");
  const dataDir = join(dir, "data");
  await mkdir(dataDir, { recursive: true });
  const store = new Store(join(dataDir, "data.sqlite"));
  await seedWorkspace(store, dir, "ws");
  for (const [id, handle] of [["astra", "astra"], ["neon", "neon"], ["worker", "worker"]]) store.roles.putRole(role(id!, handle!));
  for (const id of ["room-a", "room-b"]) {
    store.rooms.createRoom({ id, workspaceId: "ws", projectRoot: join(dir, "repo-ws"), title: id, status: "idle",
      createdAt: 1, updatedAt: 1, archivedAt: null, taskState: { roomId: id, mandateEpoch: 0, inboxGroup: "idle",
        team: { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 10 } } });
  }
  const roomA = store.rooms.getRoom("room-a")!;
  const roomB = store.rooms.getRoom("room-b")!;
  const a1 = store.roomEvents.appendEvent(roomA, { kind: "agent_message", actorType: "agent", actorId: "astra", contentText: "a1" });
  const a2 = store.roomEvents.appendEvent(roomA, { kind: "briefing", actorType: "system", actorId: "daemon", contentText: "a2" });
  const b1 = store.roomEvents.appendEvent(roomB, { kind: "agent_message", actorType: "agent", actorId: "astra", contentText: "b1" });
  store.close();
  const daemon = await startDaemon(dataDir, 0);
  try {
    await api(daemon.url, "PATCH", "/operator-state", { readActivity: { [roomA.id]: a2.id } });
    const legacyTeam: TeamConfig = { neonRoleId: "neon", astraRoleId: "astra", subagentRoleIds: ["worker"], maxConcurrency: 8 };
    const imported = await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", {
      readActivity: { [roomA.id]: a1.id, [roomB.id]: b1.id, "stale-room": 1 }, defaultTeam: legacyTeam, importLegacy: true,
    });
    assert.deepEqual(imported.readActivity, { [roomB.id]: b1.id });
    assert.deepEqual(imported.defaultTeam, legacyTeam);
    assert.equal(imported.teamRevision, 1);
    const secondLegacy = await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", {
      defaultTeam: { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 99 }, importLegacy: true,
    });
    assert.deepEqual(secondLegacy.defaultTeam, legacyTeam);
    assert.equal(secondLegacy.teamRevision, 1);
    const deletedRole = await api<OperatorStateChange>(daemon.url, "PATCH", "/operator-state", {
      defaultTeam: { astraRoleId: "astra", neonRoleId: "deleted-role", subagentRoleIds: [], maxConcurrency: 9 }, importLegacy: true,
    });
    assert.deepEqual(deletedRole.defaultTeam, legacyTeam);
    assert.equal(deletedRole.teamRevision, 1);
  } finally { await daemon.close(); }

  const freshDir = join(root, "import-fresh");
  const freshData = join(freshDir, "data");
  await mkdir(freshData, { recursive: true });
  const freshStore = new Store(join(freshData, "data.sqlite"));
  await seedWorkspace(freshStore, freshDir, "ws");
  freshStore.roles.putRole(role("astra", "astra"));
  freshStore.close();
  const fresh = await startDaemon(freshData, 0);
  try {
    assert.deepEqual(await api<OperatorStateChange>(fresh.url, "PATCH", "/operator-state", {
      defaultTeam: { astraRoleId: "astra", neonRoleId: "deleted-role", subagentRoleIds: [], maxConcurrency: 9 }, importLegacy: true,
    }), { readActivity: {}, defaultTeam: null, teamRevision: 0 });
    assert.deepEqual(await api<OperatorStateChange>(fresh.url, "PATCH", "/operator-state", {
      defaultTeam: { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 6 }, importLegacy: true,
    }), { readActivity: {}, defaultTeam: { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 6 }, teamRevision: 1 });
  } finally { await fresh.close(); }
}

async function verifyBroadcast(root: string) {
  const dir = join(root, "broadcast");
  await mkdir(dir, { recursive: true });
  const store = new Store(join(dir, "data.sqlite"));
  await seedWorkspace(store, dir, "ws");
  store.roles.putRole(role("astra", "astra"));
  store.roles.putRole(role("neon", "neon"));
  store.rooms.createRoom({ id: "room", workspaceId: "ws", projectRoot: join(dir, "repo-ws"), title: "Room", status: "idle",
    createdAt: 1, updatedAt: 1, archivedAt: null, taskState: { roomId: "room", mandateEpoch: 0, inboxGroup: "idle",
      team: { astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 10 } } });
  const event = store.roomEvents.appendEvent(store.rooms.getRoom("room")!,
    { kind: "agent_message", actorType: "agent", actorId: "astra", contentText: "visible" });
  const runtime = new RoomRuntime(store, dir, new McpBridge());
  const broadcasts: WsEnvelope[] = [];
  const unsubscribe = runtime.subscribe((envelope) => broadcasts.push(envelope));
  try {
    const first = runtime.operatorState.update({ readActivity: { room: event.id } });
    assert.deepEqual(first, { readActivity: { room: event.id }, defaultTeam: null, teamRevision: 0 });
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0]!.type, "operator.state_changed");
    assert.deepEqual(broadcasts[0]!.payload, first);
    runtime.operatorState.update({ readActivity: { room: event.id } });
    assert.equal(broadcasts.length, 1);
    const team: TeamConfig = { neonRoleId: "neon", astraRoleId: "astra", subagentRoleIds: [], maxConcurrency: 2 };
    const saved = runtime.operatorState.update({ defaultTeam: team, expectedTeamRevision: 0 });
    assert.deepEqual(saved, { readActivity: {}, defaultTeam: team, teamRevision: 1 });
    assert.equal(broadcasts.length, 2);
    assert.deepEqual(broadcasts[1]!.payload, saved);
    assert.throws(() => runtime.operatorState.update({ defaultTeam: team, expectedTeamRevision: 0 }),
      (error: unknown) => error instanceof HttpError && error.status === 409);
    assert.equal(broadcasts.length, 2);
  } finally {
    unsubscribe();
    await runtime.close();
    store.close();
  }
}

const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-operator-state-")));
try {
  await verifyLegacyUpgrade(root);
  await verifyHttp(root);
  await verifySoftDeletedActivity(root);
  await verifyRoleDeletion(root);
  await verifyLegacyImport(root);
  await verifyBroadcast(root);
  console.log("PASS operator-state: in-place legacy upgrade, read cursors, optimistic team saves, new-room defaults, one-time legacy import and broadcasts");
} finally {
  await rm(root, { recursive: true, force: true });
}
