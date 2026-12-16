/** Astra 在提交本次结果时归纳的经验。证据与验收状态另由守护进程绑定。 */
export interface TaskLesson {
  cause?: string;
  attempts?: string[];
  reuse?: string;
  invalidWhen?: string[];
  next?: string;
}

/** 接手的单位是一次有出处的委托。记录仅供查证，不能转移权限。 */
export interface TaskMemory {
  workspaceId: string;
  workspaceName: string;
  roomId: string;
  roomTitle: string;
  taskEventId: number;
  sourceEventId: number;
  updatedAt: number;
  status: "diagnosis" | "poc" | "verified" | "paused" | "decision" | "proposal" | "discussed" | "running" | "ended";
  goal: string;
  summary: string;
  cause?: string;
  attempts: string[];
  reuse?: string;
  limitations: string[];
  corrections: string[];
  progress?: string[];
  evidence: { eventId: number; label: string }[];
  next: string;
  commit?: string;
  tree?: string;
  acceptanceRevision?: number;
  archived: boolean;
  excluded: boolean;
  completed: string[];
  remaining: string[];
}

export interface HandoffCase extends TaskMemory {
  version: "same" | "changed" | "unverified" | "other-workspace";
  currentHead?: string;
}

export interface HandoffSelection {
  replyEventId: number;
  sourceEventId: number;
}

export interface HandoffReceipt {
  kind: "matched" | "ambiguous" | "missing";
  sourceEventIds: number[];
}

export interface HandoffView {
  kind: HandoffReceipt["kind"] | "stale";
  cases: HandoffCase[];
}
