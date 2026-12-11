import type { WorkContextDelivery, WorkContextSource, WorkAttemptReceipt } from "../../../shared/src/work-context.js";
import type { RoomEvent, RoomRecord, Store } from "../storage/store.js";

const maxContextBytes = 24 * 1024;
const maxSourceBytes = 2 * 1024;

interface ContextSelection {
  sourceEventIds?: number[];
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
    "fileReferences", "attachments", "diffReview", "mode", "acceptanceRevision", "planItemKey", "rationale", "writeScope", "dependsOn", "inputs", "base",
    "sourceEventIds", "evidenceEventIds", "snapshot", "limitations", "verdict", "coverage", "acceptedAt", "experiment", "findings",
  ];
  const safe = Object.fromEntries(Object.entries(payload).filter(([key]) => allowed.includes(key)));
  return { ...original, payload: safe };
}

function source(event: RoomEvent): WorkContextSource {
  const plan = event.payload as WorkContextSource["assignment"];
  if ((event.kind === "work_inputs_bound" || event.kind === "agent_assigned") && plan?.planItemKey) {
    const {nodeId,planItemKey,writeScope,dependsOn,rationale,inputs,base} = plan;
    return { eventId:event.id, kind:event.kind, actorId:event.actorId, actorType:event.actorType,
      ...excerpt(publicText(event),maxSourceBytes), assignment:{nodeId,planItemKey,writeScope,dependsOn,rationale,inputs,base} };
  }
  const payload = event.payload as WorkContextSource["references"] | undefined;
  const references = (event.kind === "human_message" || event.kind === "work_proposed") && payload ? {
    ...(payload.fileReferences?.length && { fileReferences: payload.fileReferences }),
    ...(payload.attachments?.length && { attachments: payload.attachments.map(({ id, name, mimeType }) => ({ id, name, mimeType })) }),
    ...(payload.diffReview && { diffReview: payload.diffReview }),
    ...(payload.sourceEventIds?.length && { sourceEventIds: payload.sourceEventIds }),
  } : undefined;
  const verification = event.payload as WorkContextSource["evidence"] & { code?: number };
  const evidence = ["test_result", "commit_created", "agent_artifact", "work_audit", "technical_result"].includes(event.kind) && verification ? {
    turnId: verification.turnId, nodeId: verification.nodeId, taskSourceEventId: verification.taskSourceEventId,
    head: verification.head, tree: verification.tree, indexTree: verification.indexTree,
    command: verification.command, acceptanceRevision: verification.acceptanceRevision,
    snapshot: verification.snapshot, evidenceEventIds: verification.evidenceEventIds,
    limitations: verification.limitations, verdict: verification.verdict, coverage: verification.coverage,
    kind: verification.kind, experiment: verification.experiment, findings: verification.findings,
    ...(event.kind === "test_result" && { exitCode: verification.exitCode ??
      (verification.timedOut ? -1 : verification.code), timedOut: !!verification.timedOut }),
    ...(event.kind === "commit_created" ? { commit: event.contentText } : { commit: verification.commit }),
  } : undefined;
  return { eventId: event.id, kind: event.kind, actorId: event.actorId, actorType: event.actorType,
    ...excerpt(publicText(event), maxSourceBytes),
    ...(references && Object.keys(references).length && { references }), ...(evidence && { evidence }) };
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
    ...(organization?.steeringEventIds ?? []).slice().reverse(), requestEventId, ...(selection.sourceEventIds ?? []),
    ...(organization?.materialEventIds ?? []).slice().reverse(), taskSourceEventId,
    ...(organization?.sourceEventIds ?? []).slice().reverse(),
  ].filter((id): id is number => id !== undefined))];
  const history = store.contextHistory(room.id, throughEventId, sourceEventIds);
  const byId = new Map(history.map(event => [event.id, event]));
  const pinned = sourceEventIds.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
  const query = [
    ...pinned.slice(0, 4).map(publicText),
    organization?.request, organization?.assignment?.goal,
    organization?.assignment?.background, organization?.assignment?.constraints.join(" "),
    ...history.filter(event => event.kind === "agent_message" || event.kind === "briefing" || event.kind === "work_proposed").slice(-2).map(publicText),
  ].filter(Boolean).join(" ");
  const recalled = store.recallContext(room.id, throughEventId, query);
  const selected = new Map<number, WorkContextSource>();
  const recent = history.filter(event => !sourceEventIds.includes(event.id)).reverse();
  const assignments = store.workAssignments(room.id,throughEventId,sourceEventIds);
  const candidates = [...pinned, ...recalled, ...assignments, ...recent];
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
