import type { RoomStatus } from "./room.js";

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

export interface WorkspaceSettings {
  symlinkFiles?: string[];
  setupCommand?: CommandSpec;
  opener?: "system" | "code" | "agy";
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  repoRoot: string;
  defaultBranch: string;
  createdAt: number;
  settings?: WorkspaceSettings;
  projects?: WorkspaceProject[];
  deletedAt?: number | null;
}

export interface WorkspaceProject {
  repoRoot: string;
  name: string;
  defaultBranch: string;
  createdAt: number;
  settings?: WorkspaceSettings;
  position: number;
}

export type WorkspaceSettingsUpdate = Omit<WorkspaceSettings, "setupCommand"> & { setupCommand?: CommandSpec | null };

export interface WorktreeSetup {
  status: "running" | "passed" | "failed" | "interrupted";
  exitCode?: number;
  detail?: string;
}

export interface ManagedWorktree {
  id: string;
  path: string;
  branch: string;
  head: string;
  dirty: boolean;
  roomId?: string;
  roomTitle?: string;
  roomStatus?: RoomStatus;
  canClean: boolean;
  category?: "active" | "dirty" | "unmerged" | "merged" | "idle";
  canPrune?: boolean;
}

export interface WorktreePruneResult {
  removed: string[];
  skipped: Array<{ id: string; reason: string }>;
}

export interface TaskCheckpoint {
  id: number;
  eventId: number;
  roleId: string;
  summary: string;
  createdAt: number;
  snapshot: GitSnapshot;
  taskBranch: string;
}

export interface TerminalState {
  id: string;
  command: string;
  cwd: string;
  source: "task" | "repo";
  status: "running" | "exited" | "stopped" | "failed";
  chunks: Array<{ stream: "stdout" | "stderr"; text: string }>;
  truncated: boolean;
  chunkOffset?: number;
  exitCode: number | null;
  startedAt: number;
  endedAt?: number;
  error?: string;
}

export interface DeliveryPreview {
  baseHead?: string;
  baseBranch?: string;
  originalBranch?: string;
  proposedBranch?: string;
  alternatives?: { branch: string; checkedOut: boolean }[];
  targetVersion?: string;
  defaultBranch: string;
  defaultHead: string;
  taskBranch: string;
  taskHead: string;
  mode: "fast_forward" | "merge_commit" | "already_merged" | "conflict";
  conflicts: string[];
}

export interface DeliveryResult {
  defaultBranch: string;
  commitSha: string;
  mode: Exclude<DeliveryPreview["mode"], "conflict">;
}

export type DiffSourceKind = "task" | "working_tree" | "branch";

export interface LocalBranches {
  defaultBranch: string;
  current?: string;
  branches: string[];
}

export interface DiffSourceResult {
  source: DiffSourceKind;
  base: string;
  target: string;
  stat: string;
  files: string[];
  patch: string;
  reviewable: boolean;
  review?: import("./diff-review.js").DiffReviewVersion;
}
