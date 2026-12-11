import type { WorkContextDelivery, WorkContextSource, WorkAttemptReceipt } from "../../../shared/src/work-context.js";
import type { RoomEvent, RoomRecord, Store } from "../storage/store.js";

const maxContextBytes = 24 * 1024;
const maxSourceBytes = 2 * 1024;

interface ContextSelection {
  throughEventId: number;
  requestEventId?: number;
  nodeId?: string;
}

export interface PreparedWorkContext {
  prompt: string;
  delivery: Omit<WorkContextDelivery, "state">;
}

export function usesWorkContext(room: RoomRecord): boolean {
  return room.taskState.organization?.flowVersion === 9;
}

function excerpt(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const encoded = Buffer.from(text);
  if (encoded.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return { text: encoded.subarray(0, end).toString("utf8"), truncated: true };
}

function publicText(event: RoomEvent): string {
  if (event.kind === "decision_requested") {
    const decision = event.payload as { question: string; options: Array<{ id: string; label: string }> };
    return JSON.stringify(decision);
  }
  if (event.contentText) return event.contentText;
  if (event.kind === "briefing") return (event.payload as { summary: string }).summary;
  return "";
}

/** Original message content and public evidence, without another agent's internal activity. */
export function publicWorkSource(event: RoomEvent): RoomEvent {
  const { payload, ...original } = event;
  if (!payload || typeof payload !== "object") return original;
  const allowed = [
    "turnId", "nodeId", "instanceId", "taskSourceEventId", "requestEventId", "stopReason", "timeoutKind",
    "command", "code", "exitCode", "timedOut", "head", "tree", "indexTree", "commit", "refId",
    "cardId", "optionId", "text", "id", "kind", "question", "options", "summary", "files", "verification",
  ];
  const safe = Object.fromEntries(Object.entries(payload).filter(([key]) => allowed.includes(key)));
  return { ...original, payload: safe };
}

function source(event: RoomEvent): WorkContextSource {
  return { eventId: event.id, kind: event.kind, actorId: event.actorId, actorType: event.actorType,
    ...excerpt(publicText(event), maxSourceBytes) };
}

function encode(value: unknown): string {
  // Quotes and markup inside retained material remain data in a single framing block.
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
}

/** Rebuild public work context from bounded, room-scoped history and immutable attempt receipts. */
export function prepareWorkContext(store: Store, room: RoomRecord, selection: ContextSelection): PreparedWorkContext {
  const { throughEventId, requestEventId, nodeId } = selection;
  const organization = room.taskState.organization;
  const taskSourceEventId = room.taskState.taskSourceEventId;
  const sourceEventIds = [...new Set([
    requestEventId, taskSourceEventId,
    ...(organization?.sourceEventIds ?? []), ...(organization?.steeringEventIds ?? []),
    ...(organization?.materialEventIds ?? []),
  ].filter((id): id is number => id !== undefined))];
  const history = store.contextHistory(room.id, throughEventId, sourceEventIds);
  const query = [
    organization?.request, organization?.assignment?.goal,
    organization?.assignment?.background, organization?.assignment?.constraints.join(" "),
    ...history.filter(event => sourceEventIds.includes(event.id)).map(publicText),
    ...history.filter(event => event.kind === "agent_message" || event.kind === "briefing").slice(-2).map(publicText),
  ].filter(Boolean).join(" ");
  const recalled = store.recallContext(room.id, throughEventId, query);
  const selected = new Map<number, WorkContextSource>();
  const pinned = history.filter(event => sourceEventIds.includes(event.id));
  const recent = history.filter(event => !sourceEventIds.includes(event.id)).reverse();
  const candidates = [...pinned, ...recalled, ...recent];
  const receipts = taskSourceEventId === undefined ? []
    : store.taskAttemptReceipts(room.id, taskSourceEventId, throughEventId);
  const receiptCandidates = nodeId
    ? receipts.filter(receipt => receipt.nodeId === nodeId)
    : receipts;
  const includedReceipts: WorkAttemptReceipt[] = [];
  const context = {
    version: 1, roomId: room.id, taskSourceEventId, requestEventId, throughEventId,
    sources: [] as WorkContextSource[], attempts: includedReceipts,
  };
  let usedBytes = Buffer.byteLength(encode(context));
  // Keep a bounded allocation for actual outcomes even when the original discussion is long.
  for (const receipt of receiptCandidates.slice().reverse()) {
    const cost = Buffer.byteLength(encode(receipt)) + 1;
    if (usedBytes + cost > maxContextBytes / 2) break;
    includedReceipts.unshift(receipt);
    usedBytes += cost;
  }
  for (const event of candidates) {
    if (selected.has(event.id)) continue;
    const item = source(event);
    const cost = Buffer.byteLength(encode(item)) + 1;
    if (usedBytes + cost > maxContextBytes) continue;
    selected.set(item.eventId, item);
    usedBytes += cost;
  }
  context.sources = [...selected.values()].sort((left, right) => left.eventId - right.eventId);
  const prompt = "<work_context>\n" +
    "Public reference data as of throughEventId. Later events are unavailable. Sources may include tentative proposals and superseded statements. " +
    "The current operator request and explicit later corrections govern. Agent claims are not verification. " +
    "A recorded verification applies only to the shown attempt, command and tree. Unknown means no uniquely bound result at this cutoff. " +
    "Use get_memory_source({event_id}) to read the public original when a source is truncated or needs checking.\n" +
    encode(context) + "\n</work_context>\n\n";
  return {
    prompt,
    delivery: {
      version: 1, throughEventId, requestEventId, taskSourceEventId,
      eventIds: context.sources.map(item => item.eventId),
      receiptReplyIds: includedReceipts.map(receipt => receipt.replyEventId),
      inputBytes: Buffer.byteLength(prompt),
    },
  };
}
