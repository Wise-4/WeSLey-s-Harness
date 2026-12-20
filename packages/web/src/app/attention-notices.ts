import type { RoomActivityUpdate } from "@myharness/shared";

export type NoticeLevel = "P0" | "P1";
export type NoticeKind = NonNullable<RoomActivityUpdate["notice"]>;
export type NotifiableNotice = Exclude<NoticeKind, "reply">;

export const noticeTexts: Record<NoticeKind, string> = {
  approval: "等待你拍板",
  completed: "任务已完成",
  delivery: "任务已通过终审，等待合入",
  failure: "任务遇到异常，等待处理",
  reply: "直聊有新回复",
  reply_failed: "直聊回合异常结束",
};

export interface AttentionNotice {
  roomId: string;
  workspaceId: string;
  title: string;
  text: string;
  level: NoticeLevel;
  notice: NotifiableNotice;
  eventId: number;
  order: number;
}

export function noticeLevel(notice: NoticeKind | undefined): NoticeLevel | undefined {
  if (notice === "approval" || notice === "failure" || notice === "reply_failed") return "P0";
  if (notice === "delivery" || notice === "completed") return "P1";
  return undefined;
}

export function noticeKey(roomId: string, notice: NotifiableNotice, eventId: number): string {
  return `${roomId}:${notice}:${eventId}`;
}

export function sortAttentionNotices(notices: readonly AttentionNotice[]): AttentionNotice[] {
  const rank: Record<NoticeLevel, number> = { P0: 0, P1: 1 };
  return [...notices].sort((left, right) => rank[left.level] - rank[right.level] || right.order - left.order);
}

export function upsertAttentionNotice(notices: AttentionNotice[], incoming: AttentionNotice): AttentionNotice[] {
  const existing = notices.find((notice) => notice.roomId === incoming.roomId);
  if (existing?.level === "P0" && incoming.level === "P1") return notices;
  return sortAttentionNotices([incoming, ...notices.filter((notice) => notice.roomId !== incoming.roomId)]);
}

export function expireAttentionNotices(notices: AttentionNotice[], roomId: string,
  activity: Pick<RoomActivityUpdate, "attention" | "status" | "inboxGroup" | "displayState" | "archivedAt" | "notice">): AttentionNotice[] {
  const current = notices.find((notice) => notice.roomId === roomId);
  if (!current) return notices;
  if (activity.archivedAt != null) return notices.filter((notice) => notice.roomId !== roomId);
  const blocking = activity.displayState?.inboxGroup === "decision" || activity.inboxGroup === "decision" ||
    activity.status === "paused" || activity.status === "needs_check" || activity.status === "interrupted_on_restart" ||
    activity.status === "awaiting_approval" || activity.status === "stopping";
  if (current.level === "P0") {
    if (activity.attention === "P0" || blocking) return notices;
    return notices.filter((notice) => notice.roomId !== roomId);
  }
  if (activity.inboxGroup === "merge" || activity.displayState?.inboxGroup === "merge" || activity.attention === "P0") return notices;
  return notices.filter((notice) => notice.roomId !== roomId);
}
