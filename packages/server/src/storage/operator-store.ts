import { roomActivityKinds, type OperatorState, type TeamConfig } from "@myharness/shared";
import type { StoreDatabase } from "./store-database.js";

type TeamRow = { teamJson: string | null; revision: number };
type TeamState = { defaultTeam: TeamConfig | null; teamRevision: number };
type TeamWrite = TeamState & { changed: boolean };

export class OperatorStore {
  constructor(private readonly database: StoreDatabase) { }

  snapshot(): OperatorState {
    return { readActivity: this.readActivity(), ...this.teamState() };
  }

  readActivity(): Record<string, number> {
    const rows = this.database.all<{ roomId: string; eventId: number }>(
      "SELECT room_id AS roomId, event_id AS eventId FROM operator_read_activity ORDER BY room_id");
    return Object.fromEntries(rows.map(({ roomId, eventId }) => [roomId, eventId]));
  }

  roomExists(roomId: string): boolean {
    return !!this.database.get(`SELECT 1 FROM rooms AS r JOIN workspaces AS w ON w.id = r.workspace_id
      WHERE r.id = ? AND w.deleted_at IS NULL`, roomId);
  }

  isVisibleActivity(roomId: string, eventId: number): boolean {
    return !!this.database.get(`SELECT 1 FROM events WHERE id = ? AND room_id = ? AND kind IN
      (${roomActivityKinds.map(() => "?").join(",")}) AND coalesce(json_extract(payload_json,'$.audience'),'') <> 'progress'`,
      eventId, roomId, ...roomActivityKinds);
  }

  roleExists(roleId: string): boolean {
    return !!this.database.get("SELECT 1 FROM roles WHERE id = ?", roleId);
  }

  /** MAX merge; returns only cursors that moved forward. */
  mergeReadActivity(cursors: Record<string, number>, updatedAt: number): Record<string, number> {
    const changed: Record<string, number> = {};
    const upsertVisible = this.database.statement(`INSERT INTO operator_read_activity (room_id, event_id, updated_at)
      SELECT ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM rooms AS r JOIN workspaces AS w ON w.id = r.workspace_id
        WHERE r.id = ? AND w.deleted_at IS NULL
      )
      ON CONFLICT (room_id) DO UPDATE SET event_id = excluded.event_id, updated_at = excluded.updated_at
      WHERE excluded.event_id > operator_read_activity.event_id`);
    for (const [roomId, eventId] of Object.entries(cursors)) {
      if (Number(upsertVisible.run(roomId, eventId, updatedAt, roomId).changes) > 0) changed[roomId] = eventId;
    }
    return changed;
  }

  teamState(): TeamState {
    const row = this.database.get<TeamRow>("SELECT team_json AS teamJson, revision FROM operator_team_state WHERE id = 1")!;
    return { defaultTeam: row.teamJson === null ? null : JSON.parse(row.teamJson) as TeamConfig, teamRevision: row.revision };
  }

  saveTeam(team: TeamConfig | null, expectedRevision: number): TeamWrite | undefined {
    const current = this.teamState();
    if (current.teamRevision !== expectedRevision) return undefined;
    const json = team === null ? null : JSON.stringify(team);
    if (json === (current.defaultTeam === null ? null : JSON.stringify(current.defaultTeam))) return { ...current, changed: false };
    const teamRevision = current.teamRevision + 1;
    this.database.statement("UPDATE operator_team_state SET team_json = ?, revision = ? WHERE id = 1").run(json, teamRevision);
    return { defaultTeam: team, teamRevision, changed: true };
  }

  /** Legacy migration is accepted once, before any authoritative default team exists. */
  importTeam(team: TeamConfig): TeamWrite {
    const current = this.teamState();
    if (current.teamRevision !== 0) return { ...current, changed: false };
    this.database.statement("UPDATE operator_team_state SET team_json = ?, revision = 1 WHERE id = 1").run(JSON.stringify(team));
    return { defaultTeam: team, teamRevision: 1, changed: true };
  }

  pruneRole(roleId: string): TeamWrite {
    const current = this.teamState();
    const team = current.defaultTeam;
    if (!team) return { ...current, changed: false };
    let next: TeamConfig | null;
    if (team.astraRoleId === roleId) next = null;
    else {
      const neonRoleId = team.neonRoleId === roleId ? undefined : team.neonRoleId;
      const subagentRoleIds = team.subagentRoleIds.filter((id) => id !== roleId);
      if (neonRoleId === team.neonRoleId && subagentRoleIds.length === team.subagentRoleIds.length) {
        return { ...current, changed: false };
      }
      next = { ...(neonRoleId && { neonRoleId }), astraRoleId: team.astraRoleId, subagentRoleIds, maxConcurrency: team.maxConcurrency };
    }
    const teamRevision = current.teamRevision + 1;
    this.database.statement("UPDATE operator_team_state SET team_json = ?, revision = ? WHERE id = 1")
      .run(next === null ? null : JSON.stringify(next), teamRevision);
    return { defaultTeam: next, teamRevision, changed: true };
  }
}
