import type { AcpConfigOptionView, AdoptPlanInput, CommandSpec, ContinueTarget, CoordinationFields, MessageImageInput, MessageIntent, PlanApproval,
  RoleProfile, RoomQueueItem, RoomEventKind, RoomFileReference, RoomRoleOverride, RoomStatus, TaskState, WorkspaceSettings } from "@myharness/shared";
import type { LiveTurn } from "@myharness/shared";

export type { LiveTurn };
export type ConfigOption = AcpConfigOptionView;
export type RoleInput = Omit<RoleProfile, "id" | "profileVersion" | "defaultAccess" | "avatar"> &
  Partial<Pick<RoleProfile, "defaultAccess">> & { avatar?: string | null };
export type OverrideInput = Pick<RoomRoleOverride, "model" | "effort" | "speedTier">;
export interface RolePreset {
  id: "agy" | "codex-acp" | "claude-agent-acp";
  label: string;
  acpCommand: string;
  acpArgs: string[];
}

export interface Workspace {
  id: string;
  name: string;
  repoRoot: string;
  defaultBranch: string;
  createdAt: number;
  settings?: WorkspaceSettings;
}

export interface DirectoryListing {
  path: string;
  name: string;
  parent?: string;
  isRepository: boolean;
  entries: Array<{ name: string; path: string; isRepository: boolean }>;
  shortcuts: Array<{ label: string; path: string }>;
}

export interface RoomSummary {
  id: string;
  workspaceId: string;
  title: string;
  status: RoomStatus;
  taskState: TaskState;
  createdAt: number;
  updatedAt: number;
  lastActivityId?: number;
}

export interface RoomEvent {
  id: number;
  roomId: string;
  workspaceId: string;
  seq: number;
  kind: RoomEventKind;
  actorType: "human" | "agent" | "system";
  actorId: string;
  mandateEpoch: number;
  contentText?: string;
  payload?: unknown;
  createdAt: number;
}

export interface MemoryHit {
  id: number;
  roomId?: string;
  sourceEventId?: number;
  title: string;
  snippet: string;
  createdAt: number;
}

export interface Plan {
  id: string;
  roomId: string;
  version: number;
  sourceEventId: number;
  summaryMd: string;
  constraints: string[];
  status: "draft" | "active" | "superseded";
  createdAt: number;
}

export interface RoleSession {
  roleId: string;
  roomId: string;
  override?: OverrideInput;
  sessionStatus: string;
}

export interface Approval {
  id: string;
  roleId: string;
  workspaceScopeAvailable?: boolean;
  request: {
    toolCall: {
      name?: string | null;
      title?: string | null;
      kind?: string | null;
      rawInput?: unknown;
      locations?: Array<{ path: string }> | null;
    };
    options: Array<{ kind: string }>;
  };
}

export interface GitDiff {
  files: string[];
  stat: string;
  patch: string;
}

export interface RoomHistoryPage {
  events: RoomEvent[];
  hasMoreEvents: boolean;
}

export interface RoomDetail extends RoomSummary {
  plan?: Plan;
  events: RoomEvent[];
  sessions: RoleSession[];
  diff?: GitDiff | { error: string };
  pendingApprovals: Approval[];
  continueTarget?: ContinueTarget;
  hasActiveJob?: boolean;
  retryableTurnIds?: string[];
  streamSeq: number;
  liveTurns: LiveTurn[];
  activeRoleIds?: string[];
  queue?: RoomQueueItem[];
  hasMoreEvents?: boolean;
}

export interface MessageDraft extends CoordinationFields {
  text: string;
  reviewTaskHead?: string;
  attachments?: MessageImageInput[];
  fileReferences?: RoomFileReference[];
  intent?: MessageIntent;
  planApproval?: PlanApproval;
  roleHandle?: string;
  auditHandle?: string;
  test?: CommandSpec;
  experiment?: CommandSpec;
}

export type PlanInput = AdoptPlanInput;

export function currentPendingPlan(room?: Pick<RoomSummary, "status" | "taskState">) {
  if (room?.status !== "awaiting_approval") return;
  const { pendingPlan, mandateEpoch } = room.taskState;
  return pendingPlan?.epoch === mandateEpoch ? pendingPlan : undefined;
}

export function roleOptions(room: RoomDetail | undefined, roleId: string): ConfigOption[] {
  const active = room?.liveTurns.find((turn) => turn.roleId === roleId);
  if (active?.configOptions.length) return active.configOptions;
  const recent = room?.events.findLast((event) => event.kind === "agent_message" && event.actorId === roleId);
  return (recent?.payload as { configOptions?: ConfigOption[] } | undefined)?.configOptions ?? [];
}

export const statusLabels: Record<RoomStatus, string> = {
  idle: "空闲",
  discussing: "讨论中",
  coding: "编码中",
  auditing: "审计中",
  paused: "已暂停",
  awaiting_approval: "待确认",
  interrupted_on_restart: "重启中断",
  stopping: "停止中",
  needs_check: "待核对",
};
