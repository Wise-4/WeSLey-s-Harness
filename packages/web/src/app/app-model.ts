import type { RoomActivityUpdate } from "@myharness/shared";
import { readPreference, readPreferenceObject, savePreference } from "../shared/preferences.js";
import type { ChatDisplay } from "../chat/timeline-types.js";
import type { RoomDetail, RoomSummary } from "../shared/types.js";

export const chatDisplayKey = "myharness.v8.chat-display";
export const chatDisplays: ReadonlyArray<{ id: ChatDisplay; label: string; title: string }> = [
  { id: "briefing", label: "简报", title: "只显示结论与交付摘要" },
  { id: "timeline", label: "时间线", title: "在工作面板按发生顺序查看执行记录" },
  { id: "full", label: "完整", title: "展开回复全文，在工作面板查看执行细节" },
];

export function readChatDisplay(): ChatDisplay {
  const value = readPreference(chatDisplayKey);
  return value === "timeline" || value === "full" ? value : "briefing";
}

const selectionKey = "myharness.selection";
export const dockKey = "myharness.conversation.side";

export interface Selection {
  workspaceId?: string;
  roomId?: string;
  archived?: boolean;
  searchResult?: boolean;
}

export interface RoomLists {
  workspaceId: string;
  includesArchive: boolean;
  rooms: RoomSummary[];
}

export interface HistoryTarget {
  roomId: string;
  id: number;
  opening?: RoomDetail;
}

export interface SourceReturn {
  workspaceId: string;
  roomId: string;
  archived: boolean;
  label: string;
  memory: boolean;
  records: boolean;
}

export interface AppAlert {
  text: string;
  tone: "error" | "success";
  roomId?: string;
  action?: { label: string; run(): void };
}

export type ObservedActivity = RoomActivityUpdate & { received: number };
export type Connection = "connecting" | "online" | "reconnecting";

export function mergeRoomActivity(room: RoomSummary, activity: ObservedActivity | undefined, after = 0): RoomSummary {
  if (!activity) return room;
  // Finishing a direct turn can change the foreground without touching the stored room timestamp.
  const fresh = activity.received > after;
  const current = fresh && activity.updatedAt >= room.updatedAt;
  const reply = activity.notice === "reply";
  const hasDecision = !!room.mainlineView?.needsDecision || !!room.taskState.organization?.decision ||
    room.taskState.mainline?.proposal?.status === "open" || room.taskState.mainline?.pendingConditional?.status === "blocked" ||
    room.status === "awaiting_approval";
  const hasReview = (room.mainlineView?.openReviewCount ?? 0) > 0 || !!room.taskState.mainline?.reviews?.some((review) => review.status === "open");
  const pendingDecision = reply && hasDecision;
  const pendingReview = reply && hasReview;
  const pendingMerge = reply && room.taskState.inboxGroup === "merge";
  const preserveProjection = pendingDecision || pendingReview;
  const baseMainline = room.mainlineView;
  const mainlineView = current && activity.mainlineView
    ? preserveProjection && baseMainline
      ? {
          ...baseMainline,
          ...activity.mainlineView,
          ...(pendingDecision && { needsDecision: true }),
          ...(pendingReview && { openReviewCount: Math.max(baseMainline.openReviewCount, activity.mainlineView.openReviewCount) }),
        }
      : activity.mainlineView
    : baseMainline;
  const inboxGroup = pendingDecision ? "decision" : pendingMerge ? "merge" : activity.inboxGroup;
  return { ...room, ...(fresh && { displayState: activity.displayState }),
    ...(current && { title: activity.title, status: activity.status, updatedAt: activity.updatedAt,
    ...(activity.archivedAt !== undefined && { archivedAt: activity.archivedAt }),
    ...(mainlineView && { mainlineView }),
    taskState: { ...room.taskState, inboxGroup } }),
    lastActivityId: Math.max(room.lastActivityId ?? 0, activity.lastActivityId ?? 0) };
}

export function savedSelection(): Selection {
  const query = new URLSearchParams(window.location.search);
  const workspaceId = query.get("workspace") ?? undefined;
  const roomId = query.get("room") ?? undefined;
  if (workspaceId || roomId) return { workspaceId, roomId, archived: query.get("archive") === "1" };
  const saved = readPreferenceObject(selectionKey);
  return {
    workspaceId: typeof saved.workspaceId === "string" ? saved.workspaceId : undefined,
    roomId: typeof saved.roomId === "string" ? saved.roomId : undefined,
    archived: saved.archived === true,
  };
}

export function storeSelection(selection: Selection) {
  const url = new URL(window.location.href);
  if (url.pathname !== "/") {
    url.pathname = "/";
    url.hash = "";
  }
  if (selection.workspaceId) url.searchParams.set("workspace", selection.workspaceId);
  else url.searchParams.delete("workspace");
  if (selection.roomId) url.searchParams.set("room", selection.roomId);
  else url.searchParams.delete("room");
  if (selection.archived) url.searchParams.set("archive", "1");
  else url.searchParams.delete("archive");
  window.history.replaceState(null, "", url);
  savePreference(selectionKey, selection);
}
