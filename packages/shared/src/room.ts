import type { RoleProfile } from "./roles.js";
import type { CommandSpec, GitSnapshot, RoomStatus } from "./primitives.js";
import type { WorktreeSetup, WorkspaceRecord } from "./workspace.js";
import type { EngineeringState, RoomAcceptanceView } from "./engineering.js";
import type { RoomConversationRouting } from "./message-route.js";
import type { Delegation } from "./delegation-contract.js";
import type { RoomMainline } from "./mainline.js";

export type AttentionLevel = "P0" | "P1" | "P2";

export interface RoomMainlineReviewView {
  eventId: number;
  checking: boolean;
  canRecheck: boolean;
}

export interface RoomMainlineView {
  goal?: string;
  stage?: string;
  constraints: string[];
  needsDecision: boolean;
  openReviewCount: number;
  /** Only queued, active or insufficient reviews need state beyond the mainline record. */
  reviews?: RoomMainlineReviewView[];
  acceptance?: RoomAcceptanceView;
}

export interface RoomSyncCursor {
  afterEventId: number;
  stateRevision: number;
}

export interface RoomSync {
  mode: "snapshot" | "incremental";
  afterEventId?: number;
  throughEventId: number;
}

export interface WorkspaceRoomsChanged {
  workspaceId: string;
  roomId: string;
  action: "created" | "updated" | "deleted";
}

export interface RoomQueueItem {
  id: string;
  text: string;
  roleIds: string[];
  createdAt: number;
}

/** Status of the selected dialogue; the organization's persisted status remains separate. */
export interface RoomDisplayState {
  status: RoomStatus;
  inboxGroup: InboxGroup;
  conversationRoleId: string;
}

export interface RoomActivityUpdate {
  workspaceId: string;
  title: string;
  status: RoomStatus;
  inboxGroup: InboxGroup;
  displayState?: RoomDisplayState;
  mainlineView?: RoomMainlineView;
  updatedAt: number;
  archivedAt?: number | null;
  lastActivityId?: number;
  notice?: "approval" | "completed" | "delivery" | "failure" | "reply" | "reply_failed";
  attention?: AttentionLevel;
  openedProposalEventId?: number;
}

export interface RoomRenameInput {
  title: string;
}

export interface TeamConfig {
  /** Optional Neon role for direct explanation and independent review. */
  neonRoleId?: string;
  astraRoleId: string;
  /** An empty list allows assignments to any registered role. */
  subagentRoleIds: string[];
  maxConcurrency: number;
}

export function suggestedTeam(roles: readonly Pick<RoleProfile, "id" | "handle">[]): TeamConfig {
  const astraRoleId = roles.find(({ handle }) => handle === "astra")?.id ?? "";
  return { astraRoleId, maxConcurrency: 10, subagentRoleIds: [] };
}

export interface ExecutionNode {
  id: string;
  parentId?: string;
  tier: "astra" | "subagent";
  roleId: string;
  status: "running" | "completed" | "failed" | "stopped" | "waiting";
  /** Immutable assignment, present on newly dispatched nodes. */
  goal?: string;
  /** Durable per-work key, independent of the assigning role, epoch and ACP turn. */
  planItemKey?: string;
  writeScope?: string[];
  dependsOn?: string[];
  rationale?: string;
  /** Immutable producer identities actually consumed by this assignment. */
  inputs?: Array<{ planItemKey: string; nodeId: string; commit: string }>;
  completionTurnId?: string;
  resolution?: { commit: string; tree: string; testEventId: number };
  /** Durable dispatch phase for isolated editing workers. */
  workerStage?: "queued" | "running" | "committed" | "merged" | "conflict" | "interrupted" | "failed";
  workerSetup?: WorktreeSetup;
  workerTest?: CommandSpec;
  reworkOf?: string;
  /** Most recent public activity summary for this worker. */
  progress?: string;
  summary: string;
  startedAt: number;
  endedAt?: number;
  changes?: string;
  worktree?: string;
  commit?: string;
}

export interface DecisionCard {
  kind: "functional" | "revision_limit";
  id: string;
  question: string;
  options: Array<{ id: string; label: string }>;
}

export const decisionTextLimit = 4000;

// Also stored as the payload of the operator's decision event.
export type DecisionInput = { cardId: string } & (
  { optionId: string; text?: string } | { optionId?: undefined; text: string }
);

export interface WorkerBatch {
  id: string;
  nodeIds: string[];
  base: string;
  opening: GitSnapshot;
  integration?: { tree: string; nodeIds: string[] };
}

export interface OrganizationState {
  /** Stored with the task so an incompatible database can be rejected before recovery. */
  flowVersion?: 9;
  conversationPlanEventId?: number;
  delegation?: Delegation;
  target?: { repoRoot: string; defaultBranch: string; head?: string; createdFrom?: string; pendingCreation?: boolean };
  sourceEventIds?: number[];
  materialEventIds?: number[];
  reconciledThroughEventId?: number;
  engineering?: EngineeringState;
  nodes: ExecutionNode[];
  diffReview?: { eventId: number; opening?: GitSnapshot };
  workerBatch?: WorkerBatch;
  steeringEventIds?: number[];
  request: string;
  revisionCount: number;
  phase: "astra" | "review" | "decision" | "done";
  resumePhase?: "astra" | "review";
  revisionLimitReview?: boolean;
  briefing?: { summary: string; files: string[]; verification: string };
  decision?: DecisionCard;
  assignment?: { background: string; goal: string; constraints: string[]; preferences: string };
  evidence?: { head: string; tree: string; indexTree: string; files: string[]; stat: string; verification: string; exitCode: number; test: CommandSpec };
  feedback?: string;
  operatorConstraints?: string[];
  selectedOptionId?: string;
  proposalVersion?: number;
  reproposalAttempts?: number;
}

export type InboxGroup = "decision" | "running" | "merge" | "idle";

export interface RoomUpdateInput {
  title?: string;
  team?: TeamConfig;
}

export interface DeleteResult {
  id: string;
  deleted: true;
}

/** The operator's last addressed conversation, separate from the organization owner. */
export interface RoomConversation {
  roleId: string;
  requestEventId: number;
  anchorEventId: number;
}

export type EndTaskInput = { expectedEpoch: number } & (
  | { taskSourceEventId: number; proposalEventId?: never }
  | { proposalEventId: number; taskSourceEventId?: never }
);

export interface TaskState {
  proposalsClearedThrough?: number;
  /** 结束任务时保留旧目录，此后为新委托分配独立目录。 */
  separateTaskPath?: true;
  /** Absent on older rooms; null means the operator returned to the team. */
  conversation?: RoomConversation | null;
  roomId: string;
  mandateEpoch: number;
  team?: TeamConfig;
  inboxGroup: InboxGroup;
  organization?: OrganizationState;
  taskBranch?: string;
  worktreePath?: string;
  baseCommitSha?: string;
  lastShadowTreeSha?: string;
  lastTestCommand?: string;
  lastTestExitCode?: number;
  lastAuditedTreeSha?: string;
  finalCommitSha?: string;
  /** Retained until this audited commit is replaced, even if its checkout is removed. */
  deliveryTarget?: Pick<WorkspaceRecord, "repoRoot" | "defaultBranch"> & {
    version?: string; originalBranch?: string; baseBranch?: string; proposalEventId?: number; sourceEventId?: number;
  };
  deliveredTaskSha?: string;
  pauseReason?: string;
  taskSourceEventId?: number;
  setup?: WorktreeSetup;
  test?: CommandSpec;
  turnSnapshot?: GitSnapshot;
  stoppedSnapshot?: GitSnapshot;
  ownedProcessIds?: number[];
  processCheck?: {
    status: "idle" | "paused" | "interrupted_on_restart" | "awaiting_approval" | "needs_check";
    pauseReason?: string;
    recoveryId?: string;
  };
  /** Room-level goal, constraints, current proposal and authorization shared across roles and restarts. */
  mainline?: RoomMainline;
}

export interface PreviousProcessAcknowledgement {
  recoveryId: string;
  pids: number[];
}

export interface RoomRecord {
  id: string;
  workspaceId: string;
  projectRoot?: string;
  title: string;
  status: RoomStatus;
  taskState: TaskState;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number | null;
  /** Monotonic metadata revision persisted by RoomStore. */
  stateRevision?: number;
  /** Derived by the server projection; never persisted with the room. */
  mainlineView?: RoomMainlineView;
}

export interface RoomStateChanged extends RoomConversationRouting {
  status: RoomStatus;
  taskState: TaskState;
  displayState?: RoomDisplayState;
  mainlineView?: RoomMainlineView;
  stateRevision?: number;
  archivedAt?: number | null;
  hasActiveJob?: boolean;
  activeRoleIds?: string[];
  activeTurnIds?: string[];
}
