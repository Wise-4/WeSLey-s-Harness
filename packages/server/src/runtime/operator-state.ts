import type { OperatorState, OperatorStateChange, OperatorStatePatch, TeamConfig } from "@myharness/shared";
import { HttpError } from "../errors.js";
import type { Store } from "../storage/store.js";
import { conflict } from "./room-state.js";

type TeamAction =
  | { kind: "none" }
  | { kind: "save"; team: TeamConfig | null; expectedRevision: number }
  | { kind: "import"; team: TeamConfig };

export class OperatorStateService {
  constructor(private readonly store: Store, private readonly broadcast: (change: OperatorStateChange) => void) { }

  snapshot(): OperatorState {
    const state = this.store.operatorState.snapshot();
    return { ...state, defaultTeam: this.sanitizeTeam(state.defaultTeam) };
  }

  newRoomTeam(): TeamConfig | undefined {
    return this.sanitizeTeam(this.store.operatorState.teamState().defaultTeam) ?? this.store.roles.defaultTeam();
  }

  roleDeleted(roleId: string): void {
    const pruned = this.store.transaction(() => this.store.operatorState.pruneRole(roleId));
    if (!pruned.changed) return;
    this.broadcast({ readActivity: {}, defaultTeam: pruned.defaultTeam, teamRevision: pruned.teamRevision });
  }

  update(input: OperatorStatePatch): OperatorStateChange {
    const legacy = input.importLegacy === true;
    const cursors = this.validateCursors(input.readActivity, legacy);
    const team = this.validateTeam(input, legacy);
    const result = this.store.transaction(() => {
      let teamState = this.store.operatorState.teamState();
      let teamChanged = false;
      if (team.kind === "save") {
        const saved = this.store.operatorState.saveTeam(team.team, team.expectedRevision);
        if (!saved) conflict("Default team changed. Reload the latest version before saving.");
        teamState = saved;
        teamChanged = saved.changed;
      } else if (team.kind === "import") {
        const imported = this.store.operatorState.importTeam(team.team);
        teamState = imported;
        teamChanged = imported.changed;
      }
      return { readActivity: this.store.operatorState.mergeReadActivity(cursors, Date.now()), teamState, teamChanged };
    });
    const change: OperatorStateChange = {
      readActivity: result.readActivity, defaultTeam: result.teamState.defaultTeam, teamRevision: result.teamState.teamRevision,
    };
    if (Object.keys(change.readActivity).length || result.teamChanged) this.broadcast(change);
    return change;
  }

  private validateCursors(readActivity: Record<string, number> | undefined, legacy: boolean): Record<string, number> {
    if (!readActivity) return {};
    const valid: Record<string, number> = {};
    for (const [roomId, eventId] of Object.entries(readActivity)) {
      if (!this.store.operatorState.roomExists(roomId) || !this.store.operatorState.isVisibleActivity(roomId, eventId)) {
        if (legacy) continue;
        throw new HttpError(400, "Read activity must reference a visible activity event in its room");
      }
      valid[roomId] = eventId;
    }
    return valid;
  }

  private validateTeam(input: OperatorStatePatch, legacy: boolean): TeamAction {
    if (input.defaultTeam === undefined) return { kind: "none" };
    if (legacy) {
      if (input.defaultTeam === null || !this.rolesExist(input.defaultTeam)) return { kind: "none" };
      return { kind: "import", team: input.defaultTeam };
    }
    if (input.defaultTeam === null) return { kind: "save", team: null, expectedRevision: input.expectedTeamRevision! };
    if (!this.rolesExist(input.defaultTeam)) throw new HttpError(404, "Role not found");
    return { kind: "save", team: input.defaultTeam, expectedRevision: input.expectedTeamRevision! };
  }

  private rolesExist(team: TeamConfig): boolean {
    const ids = [team.astraRoleId, ...(team.neonRoleId ? [team.neonRoleId] : []), ...team.subagentRoleIds];
    return ids.every((id) => this.store.operatorState.roleExists(id));
  }

  private sanitizeTeam(team: TeamConfig | null): TeamConfig | null {
    if (!team || !this.store.operatorState.roleExists(team.astraRoleId)) return null;
    const neonRoleId = team.neonRoleId && team.neonRoleId !== team.astraRoleId && this.store.operatorState.roleExists(team.neonRoleId)
      ? team.neonRoleId : undefined;
    const subagentRoleIds = team.subagentRoleIds.filter((id, index) =>
      team.subagentRoleIds.indexOf(id) === index && this.store.operatorState.roleExists(id));
    const maxConcurrency = Number.isSafeInteger(team.maxConcurrency) && team.maxConcurrency > 0 ? team.maxConcurrency : 10;
    return { ...(neonRoleId && { neonRoleId }), astraRoleId: team.astraRoleId, subagentRoleIds, maxConcurrency };
  }
}
