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
