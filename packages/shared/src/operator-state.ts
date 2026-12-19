import type { TeamConfig } from "./room.js";

export interface OperatorState {
  readActivity: Record<string, number>;
  defaultTeam: TeamConfig | null;
  teamRevision: number;
}

export type OperatorStateChange = OperatorState;

export interface OperatorStatePatch {
  readActivity?: Record<string, number>;
  defaultTeam?: TeamConfig | null;
  expectedTeamRevision?: number;
  importLegacy?: boolean;
}
