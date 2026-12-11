import type { AcpConfigOptionView, AgentParticipant, DiffReviewVersion, MessageDelivery, MessageImageInput,
  RoleProfile, RoomConversationRouting, RoomDisplayState, RoomQueueItem, StoredEventKind, RoomFileReference, RoomRoleOverride, RoomStatus, TaskState, WorkspaceSettings } from "@myharness/shared";
import type { LiveTurn } from "@myharness/shared";

export type { LiveTurn };
export type ConfigOption = AcpConfigOptionView;
export type RoleInput = Omit<RoleProfile, "id" | "profileVersion" | "defaultAccess" | "avatar" | "routing"> &
  Partial<Pick<RoleProfile, "defaultAccess">> & { avatar?: string | null; routing?: RoleProfile["routing"] | null };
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
  displayState?: RoomDisplayState;
  taskState: TaskState;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number | null;
  lastActivityId?: number;
}

export interface RoomEvent {
  id: number;
  roomId: string;
  workspaceId: string;
  seq: number;
  kind: StoredEventKind;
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

export interface RoleSession {
  roleId: string;
  roomId: string;
  override?: OverrideInput;
  sessionStatus: string;
}

export interface GitDiff {
  files: string[];
  stat: string;
  patch: string;
  review?: DiffReviewVersion;
}

export interface RoomHistoryPage {
  events: RoomEvent[];
  hasMoreEvents: boolean;
}

export interface RoomDetail extends RoomSummary, RoomConversationRouting {
  events: RoomEvent[];
  sessions: RoleSession[];
  diff?: GitDiff | { error: string };
  hasActiveJob?: boolean;
  retryableTurnIds?: string[];
  streamSeq: number;
  liveTurns: LiveTurn[];
  agentParticipants?: AgentParticipant[];
  activeRoleIds?: string[];
  queue?: RoomQueueItem[];
  hasMoreEvents?: boolean;
}

export type MessageDraft = MessageDelivery & {
  recipient?: "team";
  text: string;
  reviewTaskHead?: string;
  attachments?: MessageImageInput[];
  fileReferences?: RoomFileReference[];
};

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
  auditing: "终审中",
  paused: "已暂停",
  awaiting_approval: "待处理",
  interrupted_on_restart: "重启中断",
  stopping: "停止中",
  needs_check: "待核对",
};

export function dialogueStatusLabel(state: RoomDisplayState, roles: readonly Pick<RoleProfile, "id" | "handle">[]): string {
  const handle = roles.find(role => role.id === state.conversationRoleId)?.handle;
  const name = handle ? "@" + handle : "角色";
  switch (state.status) {
    case "discussing": return name + " 正在回复";
    case "idle": return "可继续与 " + name + " 对话";
    case "paused": return "与 " + name + " 的对话已中断";
    default: return statusLabels[state.status];
  }
}
