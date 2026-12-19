import { createHash } from "node:crypto";
import type {
  delegationIntent, MessageInput, MessageMedia, ReviewRequestBinding, RoomConversation, RoomQueueItem, RoomStatus, TaskState, WorkIntent,
} from "@myharness/shared";
import type { RoomEvent, RoomRecord, Store } from "../storage/store.js";
import type { DirectedReviewTarget } from "./directed-review.js";
import type { CurrentProposal } from "./work-proposals.js";
import { conflict } from "./room-state.js";
import type { resolveMessageRoutePreview } from "@myharness/shared";

export type MessageResult = RoomEvent | { queued: true; item: RoomQueueItem };
export type MessageRoute = Extract<ReturnType<typeof resolveMessageRoutePreview>, { roleId: string }>;
export type CheckedAuthorization = { eventId: number; checkEventId: number };
export type RoutedMessage = { route: MessageRoute; proposal?: CurrentProposal; intent: WorkIntent; approval: boolean; review?: DirectedReviewTarget };
export type QueuedConversation = { selected: RoomConversation | null; access?: "edit" | "readonly" };
export type QueueDrain = { rerun: boolean; roleId?: string; finished: Promise<void> };
export type QueuedMessageInput = MessageInput & {
  queuedRoute: MessageRoute;
  queuedConversation?: QueuedConversation;
  queuedTarget?: { taskSourceEventId?: number };
  queuedReviewBinding?: ReviewRequestBinding;
};
export type ProcessCheck = NonNullable<TaskState["processCheck"]>;

interface ConditionalTargetPlan {
  kind: "conditional";
  opening: RoomRecord;
  input: MessageInput;
  routed: RoutedMessage;
  media: MessageMedia;
  current: CurrentProposal;
  selectedOptionId?: string;
  epoch: number;
  mainlineRevision?: number;
  updatedAt: number;
}

export interface DialogueTargetPlan {
  kind: "dialogue";
  opening: RoomRecord;
  input: MessageInput;
  media: MessageMedia;
  workIntent: WorkIntent;
  current?: CurrentProposal;
  resume: boolean;
  intent?: ReturnType<typeof delegationIntent>;
  authorization?: CheckedAuthorization;
  selectedOptionId?: string;
  queuedId?: string;
  queuedConversation?: QueuedConversation;
  epoch: number;
  mainlineRevision?: number;
  updatedAt: number;
}

export type TargetPlan = ConditionalTargetPlan | DialogueTargetPlan;
export type DispatchOutcome =
  | { kind: "done"; result?: MessageResult; after?: () => Promise<void> }
  | { kind: "target"; plan: TargetPlan };

export const maximumQueueSize = 16;
export const maximumQueuedImageBytes = 24 * 1024 * 1024;
export const executing = new Set<RoomStatus>(["discussing", "coding", "auditing"]);
export const interrupted = new Set<RoomStatus>(["discussing", "coding", "auditing", "stopping", "awaiting_approval"]);
export const legacyProcessNotice = /^(?:Could not verify .+ exited|Could not confirm process tree \d+ exited|An owned process is still alive)$/u;

export function hasUnfinishedTask({ organization }: TaskState): boolean {
  return !!organization && organization.phase !== "done";
}

export function processCheckReason(previousPids: number[]): string {
  return previousPids.length
    ? `上次运行记录的 PID ${previousPids.join(", ")} 仍存在，当前守护进程无法确认其归属。`
    : "当前守护进程仍在核查受管进程树。进程退出后可重新核对。";
}

export function requireUnarchived(room: RoomRecord): void {
  if (room.archivedAt != null) conflict("房间已归档，请先点击「恢复房间」。");
}

export function messageContextChanged(opening: RoomRecord, current: RoomRecord): boolean {
  return current.taskState.mandateEpoch !== opening.taskState.mandateEpoch || current.taskState.worktreePath !== opening.taskState.worktreePath;
}

function requestDigest(input: MessageInput): string {
  return createHash("sha256").update(JSON.stringify([input.text, input.mode, input.expectedEpoch, input.test,
    input.reviewTaskHead, input.attachments, input.fileReferences, input.sourceEventIds,
    ...(input.reviewEventId !== undefined ? [input.reviewEventId] : []), ...(input.recipient ? [input.recipient] : []),
    ...(input.recipientRoleId ? [{ roleId: input.recipientRoleId }] : []),
    ...(input.handoff ? [{ handoff: input.handoff }] : []),
    ...(input.proposalRef ? [{ proposalRef: input.proposalRef }] : []),
    ...(input.proposal ? [input.proposal] : [])])).digest("hex");
}

export function replayMessage(store: Store, roomId: string, input: MessageInput): MessageResult | undefined {
  if (!input.requestId) return;
  const receipt = store.roomEvents.requestReceipt(roomId, input.requestId);
  if (!receipt) return;
  if (receipt.digest !== requestDigest(input)) conflict("requestId already used with different input");
  const result = JSON.parse(receipt.json) as MessageResult;
  if ("queued" in result && !store.queue.hasQueuedMessage(roomId, result.item.id)) conflict("The queued request was cancelled");
  return result;
}

export function writeReceipt(store: Store, roomId: string, input: MessageInput, result: MessageResult): MessageResult {
  if (input.requestId) store.roomEvents.writeRequestReceipt(roomId, input.requestId, requestDigest(input), result);
  return result;
}
