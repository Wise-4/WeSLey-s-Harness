import type { StoreDatabase } from "./store-database.js";
import type { RoomRoleSessionRecord } from "./store-types.js";

const sessionColumns = `room_id AS roomId, role_id AS roleId, acp_session_id AS acpSessionId, cwd,
  profile_version AS profileVersion, override_json AS overrideJson, last_seen_event_id AS lastSeenEventId,
  routing_context AS routingContext, session_status AS sessionStatus, updated_at AS updatedAt`;
type SessionRow = Omit<RoomRoleSessionRecord, "acpSessionId" | "cwd" | "override" | "lastSeenEventId" | "routingContext"> & {
  acpSessionId: string | null;
  cwd: string | null;
  overrideJson: string | null;
  lastSeenEventId: number | null;
  routingContext: string | null;
};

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

export class RoomSessionStore {
  constructor(private readonly database: StoreDatabase) { }

  getRoomRoleSession(roomId: string, roleId: string): RoomRoleSessionRecord | undefined {
    const row = this.database.get<SessionRow>(`SELECT ${sessionColumns} FROM room_role_sessions WHERE room_id = ? AND role_id = ?`,
      roomId, roleId);
    return row && decodeSession(row);
  }

  listRoomRoleSessions(roomId: string): RoomRoleSessionRecord[] {
    return this.database.all<SessionRow>(`SELECT ${sessionColumns} FROM room_role_sessions WHERE room_id = ? ORDER BY role_id`, roomId)
      .map(decodeSession);
  }

  getDialogueSession(roomId: string, roleId: string): RoomRoleSessionRecord | undefined {
    const row = this.database.get<{ checkpoint: string }>(
      "SELECT checkpoint_json AS checkpoint FROM room_dialogue_sessions WHERE room_id=? AND role_id=?", roomId, roleId);
    return row && JSON.parse(row.checkpoint) as RoomRoleSessionRecord;
  }

  dialogueAccessAt(roomId: string, roleId: string, cursor: number) {
    return this.database.get<{ access: "edit" | "readonly" }>(`SELECT json_extract(payload_json,'$.access') AS access
      FROM events WHERE room_id=? AND id>? AND kind='context_prepared'
        AND json_extract(payload_json,'$.tier')='direct' AND json_extract(payload_json,'$.roleId')=?
        AND json_extract(payload_json,'$.throughEventId')=? ORDER BY id LIMIT 1`, roomId, cursor, roleId, cursor)?.access;
  }

  putDialogueSession(session: RoomRoleSessionRecord): void {
    this.database.statement(`INSERT INTO room_dialogue_sessions VALUES (?,?,?)
      ON CONFLICT (room_id, role_id) DO UPDATE SET checkpoint_json=excluded.checkpoint_json`)
      .run(session.roomId, session.roleId, JSON.stringify(session));
  }

  resetDialogueSession(roomId: string, roleId: string): void {
    this.database.statement("DELETE FROM room_dialogue_sessions WHERE room_id=? AND role_id=?").run(roomId, roleId);
  }

  putRoomRoleSession(session: RoomRoleSessionRecord): void {
    this.database.statement(`INSERT INTO room_role_sessions (room_id, role_id, acp_session_id, cwd, profile_version, override_json,
      last_seen_event_id, routing_context, session_status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (room_id, role_id) DO UPDATE SET acp_session_id = excluded.acp_session_id, cwd = excluded.cwd,
        profile_version = excluded.profile_version, override_json = excluded.override_json, last_seen_event_id = excluded.last_seen_event_id,
        routing_context = excluded.routing_context, session_status = excluded.session_status, updated_at = excluded.updated_at`)
      .run(session.roomId, session.roleId, session.acpSessionId ?? null, session.cwd ?? null, session.profileVersion,
        JSON.stringify(session.override) ?? null, session.lastSeenEventId ?? null, session.routingContext ?? null, session.sessionStatus, session.updatedAt);
  }
}
