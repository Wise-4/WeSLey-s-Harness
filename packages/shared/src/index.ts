export type EffortLevel = string;
export type SpeedTier = "standard" | "fast";
export type RoleAccess = "discuss" | "code" | "audit";

export interface RoleProfile {
  id: string;
  handle: string;
  displayName: string;
  acpCommand: string;
  acpArgs: string[];
  model?: string;
  effort?: EffortLevel;
  speedTier?: SpeedTier;
  rolePrompt: string;
  profileVersion: number;
  defaultAccess: RoleAccess;
}

export interface RoomRoleOverride {
  roomId: string;
  roleId: string;
  model?: string;
  effort?: EffortLevel;
  speedTier?: SpeedTier;
}

export type RoomStatus =
  | "idle"
  | "discussing"
  | "coding"
  | "auditing"
  | "awaiting_approval"
  | "paused"
  | "interrupted_on_restart"
  | "stopping"
  | "needs_check";

export interface GitSnapshot {
  head: string;
  worktreeTree: string;
  indexTree: string;
}

export interface CommandSpec {
  command: string;
  args: string[];
  timeoutMs?: number;
}

export interface TaskState {
  roomId: string;
  mandateEpoch: number;
  activePlanVersion: number;
  activePlanSummary: string;
  taskBranch?: string;
  worktreePath?: string;
  baseCommitSha?: string;
  lastShadowTreeSha?: string;
  lastTestCommand?: string;
  lastTestExitCode?: number;
  lastAuditedTreeSha?: string;
  finalCommitSha?: string;
  consecutiveStallCount: number;
  activeWriterRoleId?: string;
  pauseReason?: string;
  writerRoleId?: string;
  auditRoleId?: string;
  test?: CommandSpec;
  experiment?: CommandSpec;
  turnSnapshot?: GitSnapshot;
  stoppedSnapshot?: GitSnapshot;
  ownedProcessIds?: number[];
}

export type RoomEventKind =
  | "human_message"
  | "agent_message"
  | "plan_adopted"
  | "direct_start"
  | "experiment_result"
  | "handoff_queued"
  | "code_snapshot"
  | "test_result"
  | "audit_verdict"
  | "commit_created"
  | "approval_requested"
  | "approval_resolved"
  | "paused"
  | "stopped"
  | "quota_exhausted"
  | "model_switched"
  | "restart_detected";

export interface WsEnvelope<T = unknown> {
  type:
    | "room.state_changed"
    | "event.appended"
    | "agent.chunk"
    | "diff.updated"
    | "approval.requested"
    | "approval.resolved";
  roomId: string;
  seq: number;
  ts: number;
  payload: T;
}
