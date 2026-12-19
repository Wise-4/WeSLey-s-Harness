import { activeMainlineConstraints, extractProposalOptions, proposalOptionDetail, type RoomMainline, type WorkAudit,
  type WorkAttemptReceipt, type WorkContextDelivery, type WorkContextSource, type WorkProposedPayload } from "@myharness/shared";
import { reviewSnapshot } from "./mainline-state.js";
import type { RoomEvent, RoomRecord, Store } from "../storage/store.js";

const maxContextBytes = 24 * 1024;
const maxSourceBytes = 2 * 1024;

interface ContextSelection {
  sourceEventIds?: number[];
  priorityEventIds?: number[];
  throughEventId: number;
  requestEventId?: number;
  nodeId?: string;
  afterEventId?: number;
  dialogueRoleId?: string;
  externalReader?: boolean;
}

export interface PreparedWorkContext {
  historyIds: number[];
  prompt: string;
  delivery: Omit<WorkContextDelivery, "state">;
  stoppedRequests: Set<number>;
}

function excerpt(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const encoded = Buffer.from(text);
  if (encoded.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return { text: encoded.subarray(0, end).toString("utf8"), truncated: true };
}

function publicText(event: RoomEvent): string {
  if (event.kind === "decision_requested") return JSON.stringify(event.payload);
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
    "items", "environment", "previousResolutionEventId",
    "goal", "basedOnEventId", "roleId", "selectedOptionId", "unresolved", "constraints", "proposalEventId", "proposalVersion",
    "differences", "impact", "stage", "satisfied", "detail", "conditionCheckEventId", "target", "reviewEventId",
  ];
  const safe = Object.fromEntries(Object.entries(payload).filter(([key]) => allowed.includes(key)));
  return { ...original, payload: safe };
}

function source(event: RoomEvent, mainline?: RoomMainline, maxBytes = maxSourceBytes): WorkContextSource {
  const current = event.id === mainline?.proposal?.eventId ? mainline.proposal : undefined;
  const selected = current?.status === "accepted" ? current.selectedOptionId : undefined;
  const data = event.kind === "work_proposed" ? event.payload as WorkProposedPayload : undefined;
  // 只向已授权任务投递所选项，未选项的原文仍可按事件号回查。
  const options = data?.options ?? (current || data ? extractProposalOptions(event.contentText ?? "") : undefined);
  const chosen = selected && options?.find(option => option.id === selected);
  const original = { eventId: event.id, kind: event.kind, actorId: event.actorId, actorType: event.actorType,
    ...excerpt(chosen ? proposalOptionDetail(chosen) : publicText(event), maxBytes) };
  const proposal = current || data ? {
    eventId: event.id, version: current?.version ?? data?.proposalVersion, basedOnEventId: data?.basedOnEventId,
    status: current?.status ?? data?.status, selectedOptionId: selected,
    options: (chosen ? [chosen] : options)?.slice(0, 6).map(({ id, label }) => ({ id, label: label.slice(0, 120) })),
  } : undefined;
  const audit = event.kind === "work_audit" ? event.payload as WorkAudit : undefined;
  if (audit?.stage === "proposal_review") return { ...original, review: reviewSnapshot(mainline, event, audit, audit.roleId) };
  const plan = event.payload as WorkContextSource["assignment"];
  if ((event.kind === "work_inputs_bound" || event.kind === "agent_assigned") && plan?.planItemKey) {
    const { nodeId, planItemKey, writeScope, dependsOn, rationale, inputs, base } = plan;
    return { ...original, assignment: { nodeId, planItemKey, writeScope, dependsOn, rationale, inputs, base } };
  }
  const payload = event.payload as WorkContextSource["references"] | undefined;
  const references = (event.kind === "human_message" || event.kind === "work_proposed") && payload ? {
    ...(payload.fileReferences?.length && { fileReferences: payload.fileReferences }),
    ...(payload.attachments?.length && { attachments: payload.attachments.map(({ id, name, mimeType }) => ({ id, name, mimeType })) }),
    ...(payload.diffReview && { diffReview: payload.diffReview }),
    ...(payload.sourceEventIds?.length && { sourceEventIds: payload.sourceEventIds }),
  } : undefined;
  const verification = event.payload as WorkContextSource["evidence"] & { code?: number };
  // Keep the checklist readable within the 24 KiB context budget; the original event remains retrievable by id.
  const auditItems = event.kind === "work_audit" ? verification?.items?.slice(0, 30).map(item => ({
    index: item.index, item: excerpt(item.item, 120).text, stage: item.stage, status: item.status,
    observation: excerpt(item.observation, 240).text,
    ...(item.evidenceEventIds?.length && { evidenceEventIds: item.evidenceEventIds.slice(0, 8) }),
  })) : undefined;
  const evidence = ["test_result", "commit_created", "agent_artifact", "work_audit", "technical_result"].includes(event.kind) && verification ? {
    turnId: verification.turnId, nodeId: verification.nodeId, taskSourceEventId: verification.taskSourceEventId,
    head: verification.head, tree: verification.tree, indexTree: verification.indexTree,
    command: verification.command, acceptanceRevision: verification.acceptanceRevision,
    snapshot: verification.snapshot, evidenceEventIds: verification.evidenceEventIds,
    limitations: verification.limitations, verdict: verification.verdict, coverage: verification.coverage,
    kind: verification.kind, experiment: verification.experiment, findings: verification.findings,
    ...(auditItems?.length && { items: auditItems }),
    ...(verification.environment && { environment: verification.environment }),
    ...(verification.previousResolutionEventId !== undefined && { previousResolutionEventId: verification.previousResolutionEventId }),
    satisfied: verification.satisfied, detail: verification.detail?.slice(0, 300), requestEventId: verification.requestEventId,
    proposalVersion: verification.proposalVersion, selectedOptionId: verification.selectedOptionId,
    proposalEventId: verification.proposalEventId, reviewEventId: verification.reviewEventId,
    roleId: verification.roleId, impact: verification.impact?.slice(0, 300),
    ...(event.kind === "test_result" && { exitCode: verification.exitCode ??
      (verification.timedOut ? -1 : verification.code), timedOut: !!verification.timedOut }),
    ...(event.kind === "commit_created" ? { commit: event.contentText } : { commit: verification.commit }),
  } : undefined;
  return { ...original, ...(references && Object.keys(references).length && { references }),
    ...(proposal && { proposal }), ...(evidence && { evidence }) };
}

export function encodeContext(value: unknown): string {
  // Quotes and markup inside retained material remain data in a single framing block.
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
}

/** Rebuild public work context from bounded, room-scoped history and immutable attempt receipts. */
export function prepareWorkContext(store: Store, room: RoomRecord, selection: ContextSelection): PreparedWorkContext {
  const { throughEventId, requestEventId, nodeId, afterEventId = 0, dialogueRoleId } = selection;
  const organization = room.taskState.organization;
  const mainline = room.taskState.mainline;
  const taskSourceEventId = room.taskState.taskSourceEventId;
  const priorityEventIds = [...new Set(selection.priorityEventIds ?? [])].filter(id => id <= throughEventId);
  const prioritySet = new Set(priorityEventIds);
  // 本轮明确引用的原话优先于增量游标。引用只交付正文，不恢复旧动作或旧附件。
  const request = requestEventId && requestEventId <= throughEventId ? store.roomEvents.getEvent(room.workspaceId, requestEventId) : undefined;
  const quoted = new Set(request?.roomId === room.id && request.kind === "human_message"
    ? (request.payload as { sourceEventIds?: number[] } | undefined)?.sourceEventIds : undefined);
  const mainlineIds = new Set([
    ...(afterEventId ? [] : [mainline?.goal?.sourceEventId, mainline?.proposal?.eventId,
      ...activeMainlineConstraints(mainline).toReversed().map(item => item.sourceEventId),
      mainline?.authorization?.requestEventId, mainline?.pendingConditional?.requestEventId]),
    ...(mainline?.reviews.filter(r => r.status === "open" && r.proposalEventId === mainline.proposal?.eventId).map(r => r.eventId) ?? []),
    mainline?.pendingConditional?.result?.eventId,
  ].filter((id): id is number => id !== undefined && id <= throughEventId));
  const sourceEventIds = [...new Set([
    ...priorityEventIds,
    requestEventId, ...(organization?.materialEventIds?.toReversed() ?? []),
    ...quoted, ...(organization?.steeringEventIds?.toReversed() ?? []), ...(selection.sourceEventIds ?? []), taskSourceEventId,
    ...(organization?.sourceEventIds?.toReversed() ?? []),
    ...mainlineIds,
  ].filter((id): id is number => id !== undefined && (prioritySet.has(id) || id > afterEventId || id === requestEventId ||
    quoted.has(id) || mainlineIds.has(id))))];
  const historyIds = new Set<number>();
  const history = store.roomEvents.contextHistory(room.id, throughEventId, sourceEventIds, afterEventId).filter(event => {
    const reply = event.payload as { sideDiscussion?: boolean; requestEventId?: number; externalHistory?: boolean; historyIds?: number[] } | undefined;
    if (!quoted.has(event.id) && afterEventId && event.kind === "agent_message" && event.actorId === dialogueRoleId &&
        reply?.sideDiscussion && reply.requestEventId !== undefined && reply.requestEventId <= afterEventId) return false;
    if (event.id !== requestEventId && store.memory.withdrawnMessage(event)) return false;
    if (!reply?.externalHistory) return true;
    if (!selection.externalReader || !reply.historyIds || !store.memory.visibleHistory(room.id,reply.historyIds,throughEventId)) return false;
    for (const id of reply.historyIds) historyIds.add(id);
    return true;
  });
  const byId = new Map(history.map(event => [event.id, event]));
  const pinned = sourceEventIds.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
  const priorityEvents = priorityEventIds.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
  const recalled = afterEventId ? [] : store.roomEvents.recallContext(room.id, throughEventId, [
    ...pinned.slice(0, 4).map(publicText),
    organization?.request, organization?.assignment?.goal,
    organization?.assignment?.background, organization?.assignment?.constraints.join(" "),
    ...history.filter(event => event.kind === "agent_message" || event.kind === "briefing" || event.kind === "work_proposed").slice(-2).map(publicText),
  ].filter(Boolean).join(" "));
  const assignments = afterEventId ? [] : store.roomEvents.workAssignments(room.id, throughEventId, sourceEventIds);
  const candidates = [...pinned.filter(event => !prioritySet.has(event.id)), ...recalled, ...assignments, ...history.reverse()];
  const stoppedRequests = store.roomEvents.stoppedDialogueRequests(room.id, quoted.size ? Math.min(afterEventId, ...quoted) : afterEventId, throughEventId);
  const receipts = taskSourceEventId === undefined ? []
    : store.roomEvents.taskAttemptReceipts(room.id, taskSourceEventId, throughEventId);
  const includedReceipts: WorkAttemptReceipt[] = [];
  const context = {
    version: 1, roomId: room.id, taskSourceEventId, requestEventId, throughEventId,
    sources: [] as WorkContextSource[], attempts: includedReceipts,
  };
  const baseBytes = Buffer.byteLength(encodeContext(context));
  let usedBytes = baseBytes;
  const seen = new Set<number>();
  const addSource = (event: RoomEvent, maxBytes = maxSourceBytes, compact = false, itemBudget = Number.POSITIVE_INFINITY) => {
    if (seen.has(event.id)) return;
    seen.add(event.id);
    let item = source(event, mainline, maxBytes);
    if (stoppedRequests.has(event.id)) item.stoppedBeforePrompt = true;
    let cost = Buffer.byteLength(encodeContext(item)) + 1;
    if (compact && cost > itemBudget) {
      item = source(event, mainline, 160);
      if (stoppedRequests.has(event.id)) item.stoppedBeforePrompt = true;
      cost = Buffer.byteLength(encodeContext(item)) + 1;
    }
    if (compact && cost > itemBudget) {
      item = { eventId: event.id, kind: event.kind, actorType: event.actorType, actorId: event.actorId,
        text: excerpt(publicText(event), 160).text, truncated: true,
        ...(stoppedRequests.has(event.id) && { stoppedBeforePrompt: true as const }) };
      cost = Buffer.byteLength(encodeContext(item)) + 1;
    }
    if (usedBytes + cost > maxContextBytes) return;
    context.sources.push(item);
    usedBytes += cost;
  };
  const priorityItemBudget = priorityEvents.length
    ? Math.max(160, Math.min(maxSourceBytes, Math.floor(Math.max(0, maxContextBytes - baseBytes - 1024) / priorityEvents.length)))
    : maxSourceBytes;
  for (const event of priorityEvents) addSource(event, priorityItemBudget, true, priorityItemBudget);
  // Keep a bounded allocation for actual outcomes even when the original discussion is long.
  for (const receipt of receipts.reverse()) {
    if (nodeId && receipt.nodeId !== nodeId) continue;
    if (Math.max(receipt.replyEventId, receipt.verification.eventId ?? 0, receipt.artifact?.eventId ?? 0) <= afterEventId) continue;
    const cost = Buffer.byteLength(encodeContext(receipt)) + 1;
    if (usedBytes + cost > maxContextBytes / 2) break;
    includedReceipts.unshift(receipt);
    usedBytes += cost;
  }
  for (const event of candidates) {
    addSource(event);
  }
  context.sources.sort((left, right) => left.eventId - right.eventId);
  const prompt = "<work_context>\n" +
    (afterEventId ? "New public reference data since the previous delivery. Use retained conversation for older context. " : "") +
    "Public reference data as of throughEventId. Later events are unavailable. Sources may include tentative proposals and superseded statements. " +
    "The current operator request and explicit later corrections govern. Agent claims are not verification. " +
    (stoppedRequests.size ? "Requests marked stoppedBeforePrompt are history only. Do not act on them without a new instruction. " : "") +
    "A recorded verification applies only to the shown attempt, command and tree. Unknown means no uniquely bound result at this cutoff. " +
    "Use get_memory_source({event_id}) to read the public original when a source is truncated or needs checking.\n" +
    encodeContext(context) + "\n</work_context>\n\n";
  return {
    prompt,
    historyIds: [...historyIds],
    stoppedRequests,
    delivery: {
      version: 1, throughEventId, requestEventId, taskSourceEventId,
      eventIds: context.sources.map(item => item.eventId),
      receiptReplyIds: includedReceipts.map(receipt => receipt.replyEventId),
      inputBytes: Buffer.byteLength(prompt),
    },
  };
}
