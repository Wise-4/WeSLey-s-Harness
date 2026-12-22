import type { AcpConfigOptionView, AgentParticipant, DiffReviewVersion, LiveTurn, OverrideInput, RoomHistoryPage, RoomHistoryContext, WorkspaceProject,
  RoleProfile, RoomConversationRouting, RoomDisplayState, RoomEvent, RoomQueueItem, RoomRecord, RoomStatus, RoomSync } from "@myharness/shared";

export type { LiveTurn, OverrideInput, RoomEvent, RoomHistoryPage };
export type { MessageInput as MessageDraft, RoleInput, WorkspaceRecord as Workspace } from "@myharness/shared";
export type ConfigOption = AcpConfigOptionView;
export interface RolePreset {
  id: "agy" | "codex-acp" | "claude-agent-acp";
  label: string;
  acpCommand: string;
  acpArgs: string[];
  recent?: { roleId: string; profileVersion: number; configOptions: ConfigOption[] }[];
}

export interface DirectoryListing {
  path: string;
  name: string;
  parent?: string;
  isRepository: boolean;
  entries: Array<{ name: string; path: string; isRepository: boolean }>;
  shortcuts: Array<{ label: string; path: string }>;
}

export interface RoomSummary extends RoomRecord {
  displayState?: RoomDisplayState;
  lastActivityId?: number;
}

export interface MemoryHit {
  id: number;
  workspaceId?: string;
  workspaceName?: string;
  roomId?: string;
  sourceEventId?: number;
  title: string;
  snippet: string;
  createdAt: number;
}

export type MemorySource = Pick<MemoryHit, "workspaceId" | "roomId" | "sourceEventId">;

export interface GitDiff {
  files: string[];
  stat: string;
  patch: string;
  review?: DiffReviewVersion;
}

export function isFolderRoom(room: RoomDetail): boolean {
  const project = room.projectRoot ? room.projects?.find(p => p.repoRoot === room.projectRoot) : room.projects?.[0];
  return project?.defaultBranch === "";
}

export interface RoomDetail extends RoomSummary, RoomConversationRouting {
  projectRoot?: string;
  projects?: WorkspaceProject[];
  events: RoomEvent[];
  history?: RoomHistoryPage;
  historyContext?: RoomHistoryContext;
  openingHistory?: boolean;
  pendingMemoryCount?: number;
  hasProposal?: boolean;
  sessions: { roleId: string; override?: OverrideInput }[];
  diff?: GitDiff | { error: string };
  hasActiveJob?: boolean;
  streamSeq: number;
  liveTurns: LiveTurn[];
  agentParticipants?: AgentParticipant[];
  activeRoleIds?: string[];
  queue?: RoomQueueItem[];
  hasMoreEvents?: boolean;
  sync?: RoomSync;
}

export function roleOptions(room: RoomDetail | undefined, role: RoleProfile, preset?: RolePreset, model?: string): ConfigOption[] {
  // A saved role can be pointed at another host. Unversioned history only identifies its original profile.
  type Snapshot = { profileVersion?: number; configOptions?: ConfigOption[] };
  const compatible = (snapshot?: Snapshot) => snapshot?.configOptions?.length && (snapshot.profileVersion ?? 1) === role.profileVersion &&
    (!model || snapshot.configOptions.some(o => o.key === "model" && o.currentValue === model));
  const active = room?.liveTurns.find(turn => turn.roleId === role.id && compatible(turn));
  if (active) return active.configOptions;
  const recent = room?.events.findLast(event => event.kind === "agent_message" && event.actorId === role.id &&
    compatible(event.payload as Snapshot | undefined));
  return (recent?.payload as Snapshot | undefined)?.configOptions ??
    preset?.recent?.find(snapshot => snapshot.roleId === role.id && compatible(snapshot))?.configOptions ?? [];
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

export function progressLabel(stage?: string) {
  if (stage === "ended") return "任务已结束";
  if (stage === "retargeted") return "调整交付目标";
  if (stage === "withdrawn") return "方案已撤回";
  if (stage === "review_stale") return "复核未写回";
  return stage === "merged" ? "已整合" : stage === "conflict" ? "整合冲突" : "任务进展";
}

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

export function roomHeadline(room: RoomSummary, roles: readonly RoleProfile[]) {
  const { status, displayState: focus, taskState } = room;
  if (room.archivedAt != null) return { status, label: "已归档" };
  const group = focus?.inboxGroup ?? taskState.inboxGroup;
  if (status === "needs_check" || status === "stopping") return { status, label: statusLabels[status] };
  if (focus && focus.status !== "idle") return { status: focus.status, label: dialogueStatusLabel(focus, roles) };
  if (group === "decision" && taskState.organization?.decision) return { status: "awaiting_approval", label: "待你决定" };
  if (group === "merge") return { status, label: "待合入" };
  if (group === "running") {
    if (taskState.organization?.engineering?.stage === "communicate" && taskState.organization.phase !== "done") {
      return { status, label: "正在整理简报" };
    }
    if (status === "coding") return { status, label: "正在实现" };
    if (status === "auditing") {
      const stage = taskState.organization?.engineering?.stage;
      const label = stage === "audit" ? "独立审查中" : stage === "accept" ? "Astra 验收中" : "验证中";
      return { status, label };
    }
    if (status === "discussing" && taskState.organization?.phase === "astra") return { status, label: "Astra 分析中" };
    if (status === "idle") return { status: "discussing", label: "执行中" };
  }
  return focus ? { status: focus.status, label: dialogueStatusLabel(focus, roles) } : { status, label: statusLabels[status] };
}
