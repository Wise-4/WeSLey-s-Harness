import type { AgentToolActivity } from "./turns.js";
import type { DecisionInput } from "./room.js";

export interface RoomSearchHit {
  roomId: string;
  title: string;
  archivedAt: number | null;
  eventId: number | null;
  snippet: string | null;
}

export interface RoomSearchPage {
  hits: RoomSearchHit[];
  beforeId?: number;
}

export interface AgentParticipant {
  roleId: string;
  turns: number;
  lastAt: number;
}

export type AgentHistoryKind = "agent_assigned" | "agent_message" | "agent_silent" | "tool_denied" | "agent_artifact" | "test_result";

export interface AgentHistoryEntry {
  id: number;
  kind: AgentHistoryKind;
  createdAt: number;
  preview?: string;
  nodeId?: string;
  stopReason?: string;
  commit?: string;
  exitCode?: number;
  hasDiff: boolean;
}

export interface AgentHistoryPage {
  entries: AgentHistoryEntry[];
  beforeId?: number;
}

export interface AgentHistoryDetail {
  text?: string;
  tools?: Array<Pick<AgentToolActivity, "title" | "kind" | "status">>;
  toolCount?: number;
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

export interface RoomHistoryContext {
  answers?: DecisionInput[];
  undone?: number[];
}

export interface RoomHistoryPage {
  events: RoomEvent[];
  hasMoreEvents: boolean;
  hasNewerEvents?: boolean;
  historyContext?: RoomHistoryContext;
}

export type RoomEventKind =
  | "acp_setup_retry"
  | "work_proposed"
  | "work_progress"
  | "work_inputs_bound"
  | "work_audit"
  | "technical_result"
  | "context_prepared"
  | "agent_silent"
  | "agent_assigned"
  | "agent_artifact"
  | "checkpoint.created"
  | "memory.updated"
  | "memory.confirmed"
  | "memory.undone"
  | "human_message"
  | "agent_message"
  | "attachment_notice"
  | "decision_requested"
  | "briefing"
  | "tool_denied"
  | "code_snapshot"
  | "test_result"
  | "commit_created"
  | "paused"
  | "stopped"
  | "quota_exhausted"
  | "model_switched"
  | "role_session_reset"
  | "previous_processes_detached"
  | "worktree_missing"
  | "restart_detected";

// Persisted V1–V7 events keep their original kind when clients page through history.
export type StoredEventKind = RoomEventKind | "plan_proposed" | "plan_adopted" | "direct_start" | "experiment_result" |
  "handoff_queued" | "audit_verdict" | "approval_requested" | "approval_resolved";

export const roomActivityKinds = ["agent_message", "briefing", "decision_requested", "commit_created", "paused", "stopped", "quota_exhausted", "agent_silent"] as const satisfies readonly RoomEventKind[];
export function isRoomActivity(event: {kind:string;payload?:unknown}): boolean {
  return roomActivityKinds.some(kind => kind === event.kind) && (event.payload as {audience?:string} | undefined)?.audience !== "progress";
}


export const roomMilestoneLabels = {
  human_message: "操作者",
  decision_requested: "拍板",
  briefing: "简报",
  paused: "暂停",
  stopped: "中断",
  quota_exhausted: "额度受限",
  restart_detected: "服务重启",
  tool_denied: "工具被拒绝",
  attachment_notice: "附件异常",
  worktree_missing: "工作树缺失",
  agent_silent: "角色静默",
  test_result: "验证失败",
  agent_message: "回复异常",
} as const satisfies Partial<Record<RoomEventKind, string>>;

export interface RoomMilestone {
  id: number;
  kind: keyof typeof roomMilestoneLabels;
  createdAt: number;
  summary: string;
}

export interface WorkMilestone extends Omit<RoomMilestone, "kind"> {
  kind: RoomEventKind;
  taskSourceEventId: number;
  nodeId?: string;
  planItemKey?: string;
  tree?: string;
  exitCode?: number;
  verdict?: string;
  stage?: string;
}

export interface WsEnvelope<T = unknown> {
  type:
    | "room.state_changed"
    | "room.queue_changed"
    | "memory.candidates"
    | "operator.state_changed"
    | "workspace.room_activity"
    | "workspace.rooms_changed"
    | "workspace.removed"
    | "terminal.updated"
    | "event.appended"
    | "turn.progress"
    | "agent.chunk"
    | "diff.updated"
    | "diff.invalidated";
  roomId: string;
  seq: number;
  ts: number;
  payload: T;
}
