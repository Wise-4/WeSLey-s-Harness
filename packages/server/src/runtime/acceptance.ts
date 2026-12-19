import type { AcceptanceConclusion, AcceptanceEntry, AcceptanceRow, AcceptanceStatus, EngineeringAudit,
  EngineeringAuditItem, GitSnapshot, RoomAcceptanceView } from "@myharness/shared";
import { isStructuredAcceptance, normalizeAcceptance, summarizeAcceptance } from "@myharness/shared";
import type { RoomEvent, Store } from "../storage/store.js";

const localEnvironment = "local";
/** Written only after validating all per-item references on the immutable audit event. */
export const auditItemsEvidenceVersion = 1;

export interface AcceptanceEvidenceContext {
  roomId: string;
  workspaceId: string;
  taskSourceEventId?: number;
  acceptanceRevision: number;
  candidate: GitSnapshot;
}

function sameSnapshot(a: GitSnapshot, b: GitSnapshot) {
  return a.head === b.head && a.indexTree === b.indexTree && a.worktreeTree === b.worktreeTree;
}

interface EvidencePayload {
  taskSourceEventId?: number;
  acceptanceRevision?: number;
  tree?: string;
  head?: string;
  indexTree?: string;
  snapshot?: GitSnapshot;
  exitCode?: number;
  code?: number;
  timedOut?: boolean;
  verdict?: string;
  environment?: string;
}

interface StoredAuditPayload extends EngineeringAudit {
  taskSourceEventId?: number;
  stage?: string;
  itemsEvidenceVersion?: number;
}

function sameTestCandidate(payload: EvidencePayload, candidate: GitSnapshot) {
  if (payload.tree !== candidate.worktreeTree) return false;
  if (payload.head != null && payload.head !== candidate.head) return false;
  if (payload.indexTree != null && payload.indexTree !== candidate.indexTree) return false;
  return true;
}

/** Passed items require an independent successful test_result; other statuses may cite any bound local evidence. */
function usableEvidence(event: RoomEvent | undefined, context: AcceptanceEvidenceContext,
  status: AcceptanceStatus): boolean {
  if (!event || event.roomId !== context.roomId || context.taskSourceEventId === undefined) return false;
  if (event.kind !== "test_result" && event.kind !== "work_audit") return false;
  const payload = event.payload as EvidencePayload | undefined;
  if (!payload || payload.taskSourceEventId !== context.taskSourceEventId) return false;
  if (payload.acceptanceRevision !== context.acceptanceRevision) return false;
  if ((payload.environment ?? localEnvironment) !== localEnvironment) return false;
  if (status === "passed") {
    if (event.kind !== "test_result" || !sameTestCandidate(payload, context.candidate)) return false;
    const code = payload.exitCode ?? (payload.timedOut ? -1 : payload.code);
    return !payload.timedOut && code === 0;
  }
  if (event.kind === "test_result") return sameTestCandidate(payload, context.candidate);
  return !!payload.snapshot && sameSnapshot(payload.snapshot, context.candidate);
}

/** Reject an all-staging/prod checklist before implementation can begin. */
export function validateAcceptanceChecklist(acceptance: AcceptanceEntry[]): void {
  const checklist = normalizeAcceptance(acceptance);
  if (!checklist.length) throw new Error("验收清单为空，不能开始实现。");
  if (!checklist.some(entry => entry.stage === "local")) {
    throw new Error("本地验收至少需要一项可验证事项，不能仅凭后续环境事项放行。");
  }
}

/** Validate submit_audit items at the MCP boundary and again before recording the audit. */
export function validateAuditItems(input: {
  acceptance: AcceptanceEntry[];
  items: AcceptanceConclusion[] | undefined;
  verdict: "pass" | "revise";
  context: AcceptanceEvidenceContext;
  store: Store;
}): EngineeringAuditItem[] | undefined {
  const checklist = normalizeAcceptance(input.acceptance);
  if (!input.items) {
    if (isStructuredAcceptance(input.acceptance)) {
      throw new Error("新的验收清单需要逐项结论与观测；请在 submit_audit 中提交覆盖全部 " + checklist.length + " 项的 items。");
    }
    return undefined;
  }
  if (!checklist.length) throw new Error("验收清单为空，不能提交逐项结论。");
  if (input.items.length !== checklist.length) {
    throw new Error("逐项结论须覆盖全部 " + checklist.length + " 项验收事项，当前为 " + input.items.length + " 项。");
  }
  const evidence = input.store.roomEvents.eventsByIds(input.context.workspaceId,
    [...new Set(input.items.flatMap(item => item.evidenceEventIds ?? []))]);
  const seen = new Set<number>();
  const checked = new Map<string, boolean>();
  const normalized = [...input.items].sort((a, b) => a.index - b.index).map(item => {
    if (!Number.isInteger(item.index) || item.index < 0 || item.index >= checklist.length) {
      throw new Error("逐项结论包含无效的清单序号 " + item.index);
    }
    if (seen.has(item.index)) throw new Error("逐项结论重复了清单序号 " + item.index);
    seen.add(item.index);
    const frozen = checklist[item.index]!;
    if (!item.observation.trim()) throw new Error("第 " + (item.index + 1) + " 项缺少观测说明。");
    if (frozen.stage !== "local" && (item.status === "passed" || item.status === "failed")) {
      throw new Error((frozen.stage === "staging" ? "预发布" : "生产") + "事项不能使用本地证据判定通过或失败，请标为待验或搁置。");
    }
    const cited = [...new Set(item.evidenceEventIds ?? [])];
    if (frozen.stage !== "local" && cited.length) throw new Error("预发布/生产事项不能复用本地证据。");
    if (frozen.stage === "local") {
      if (item.status === "passed" && !cited.length) {
        throw new Error("第 " + (item.index + 1) + " 项已通过，但缺少独立证据事件 ID；请显式引用本房间、本任务、本版本候选的成功 test_result，不能用审查自身或空证据代替。");
      }
      for (const id of cited) {
        const key = id + ":" + item.status;
        let valid = checked.get(key);
        if (valid === undefined) {
          valid = usableEvidence(evidence.get(id), input.context, item.status);
          checked.set(key, valid);
        }
        if (!valid) {
          throw new Error("证据事件 #" + id + " 不是本房间、本任务、本验收版本、本候选的真实独立证据（已通过项须引用成功的 test_result），不能作为验收依据。");
        }
      }
    }
    return { index: item.index, item: frozen.item, stage: frozen.stage, status: item.status, observation: item.observation,
      ...(cited.length && { evidenceEventIds: cited }) };
  });
  if (input.verdict === "pass") {
    if (!checklist.some(entry => entry.stage === "local")) {
      throw new Error("本地验收至少需要一项可验证事项，不能仅凭后续环境事项放行。");
    }
    const missing = normalized.filter(item => item.stage === "local" && item.status !== "passed");
    if (missing.length) {
      throw new Error("本地必选事项未全部通过，不能验收放行：" + missing.map(item =>
        "第 " + (item.index + 1) + " 项（" + item.status + "）").join("、"));
    }
  }
  return normalized;
}

function boundAuditPayload(event: RoomEvent | undefined,
  context: AcceptanceEvidenceContext & { audit: EngineeringAudit }): StoredAuditPayload | undefined {
  if (!event || event.roomId !== context.roomId || event.kind !== "work_audit" || context.taskSourceEventId === undefined) return undefined;
  const payload = event.payload as StoredAuditPayload | undefined;
  if (!payload || payload.stage !== undefined || payload.taskSourceEventId !== context.taskSourceEventId) return undefined;
  if (payload.nodeId !== context.audit.nodeId || payload.acceptanceRevision !== context.acceptanceRevision ||
      payload.acceptanceRevision !== context.audit.acceptanceRevision || payload.verdict !== context.audit.verdict) return undefined;
  if (!payload.snapshot || !sameSnapshot(payload.snapshot, context.candidate) ||
      !sameSnapshot(context.audit.snapshot, context.candidate)) return undefined;
  if ((payload.environment ?? localEnvironment) !== localEnvironment ||
      (context.audit.environment ?? localEnvironment) !== localEnvironment) return undefined;
  if (!Array.isArray(payload.findings) || !payload.coverage) return undefined;
  return payload;
}

/** Resolve the immutable audit event once by its persisted id, with a legacy lookup fallback. */
export function persistedAudit(input: {
  store: Store;
  roomId: string;
  workspaceId: string;
  taskSourceEventId?: number;
  acceptanceRevision: number;
  candidate?: GitSnapshot;
  audit?: EngineeringAudit;
}): { event: RoomEvent; audit: EngineeringAudit; itemsEvidenceValidated: boolean } | undefined {
  const { audit, candidate, taskSourceEventId } = input;
  if (!audit || !candidate || taskSourceEventId === undefined || audit.acceptanceRevision !== input.acceptanceRevision ||
      !sameSnapshot(audit.snapshot, candidate)) return undefined;
  let event: RoomEvent | undefined;
  if (audit.eventId !== undefined) {
    event = input.store.roomEvents.getEvent(input.workspaceId, audit.eventId);
  } else {
    const row = input.store.roomEvents.workAuditEvent(input.roomId, taskSourceEventId, audit.nodeId, input.acceptanceRevision);
    event = row ? input.store.roomEvents.getEvent(input.workspaceId, row.id) : undefined;
  }
  const payload = boundAuditPayload(event, { roomId: input.roomId, workspaceId: input.workspaceId,
    taskSourceEventId, acceptanceRevision: input.acceptanceRevision, candidate, audit });
  if (!event || !payload) return undefined;
  const { itemsEvidenceVersion, ...auditPayload } = payload;
  return { event, audit: auditPayload, itemsEvidenceValidated: itemsEvidenceVersion === auditItemsEvidenceVersion };
}

/** Final acceptance gate: structured local items must pass with revalidated independent evidence. */
export function checklistAcceptanceError(input: {
  acceptance: AcceptanceEntry[];
  audit: EngineeringAudit;
  auditEventId?: number;
  store: Store;
  context: AcceptanceEvidenceContext;
}): string | undefined {
  if (!isStructuredAcceptance(input.acceptance)) return undefined;
  if (!input.auditEventId) return "独立审查缺少可回查的原件，不能验收放行。";
  if (input.audit.verdict !== "pass") return "独立审查未通过，不能验收放行。";
  try {
    validateAuditItems({ acceptance: input.acceptance, items: input.audit.items, verdict: input.audit.verdict,
      context: input.context, store: input.store });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const checklist = normalizeAcceptance(input.acceptance);
  const conclusions = new Map(input.audit.items!.map(item => [item.index, item]));
  const mismatched = checklist.flatMap((entry, index) => {
    const conclusion = conclusions.get(index);
    return !conclusion || conclusion.item !== entry.item || conclusion.stage !== entry.stage ? [index] : [];
  });
  if (mismatched.length) return "逐项验收结论与冻结清单不一致：" + mismatched.map(index => "第 " + (index + 1) + " 项").join("、");
  return undefined;
}

/**
 * Derive the four-field checklist for room.mainlineView from the persisted review event.
 * New audits are trusted after write-time validation; legacy audits batch-check their original
 * evidence once, never per item. Old checklists and invalid audits stay pending.
 */
export function buildAcceptanceView(input: {
  acceptance: AcceptanceEntry[];
  acceptanceRevision: number;
  audit?: EngineeringAudit;
  candidate?: GitSnapshot;
  auditEventId?: number;
  itemsEvidenceValidated?: boolean;
  context?: AcceptanceEvidenceContext;
  store?: Store;
}): RoomAcceptanceView {
  const checklist = normalizeAcceptance(input.acceptance);
  const structured = isStructuredAcceptance(input.acceptance);
  const audit = input.audit;
  const valid = !!audit && !!input.candidate && audit.acceptanceRevision === input.acceptanceRevision &&
    sameSnapshot(audit.snapshot, input.candidate) && (!structured || input.auditEventId !== undefined);
  const items = valid && audit?.items?.length ? audit.items : undefined;
  const conclusions = items ? new Map(items.map(item => [item.index, item])) : undefined;
  const legacyEvidence = structured && items && !input.itemsEvidenceValidated
    ? input.store && input.context
      ? input.store.roomEvents.eventsByIds(input.context.workspaceId,
          [...new Set(items.flatMap(item => checklist[item.index]?.stage === "local" ? item.evidenceEventIds ?? [] : []))])
      : new Map<number, RoomEvent>()
    : undefined;
  const rows: AcceptanceRow[] = checklist.map((entry, index) => {
    const conclusion = conclusions?.get(index);
    if (!valid || !conclusion || conclusion.item !== entry.item || conclusion.stage !== entry.stage) {
      return { item: entry.item, stage: entry.stage, status: "pending", evidenceEventIds: [] };
    }
    let status: AcceptanceStatus = conclusion.status;
    if (entry.stage !== "local" && (status === "passed" || status === "failed")) status = "pending";
    let evidence = entry.stage === "local" ? [...new Set(conclusion.evidenceEventIds ?? [])] : [];
    if (legacyEvidence && evidence.length) {
      const context = input.context;
      if (!context || !evidence.every(id => usableEvidence(legacyEvidence.get(id), context, conclusion.status))) evidence = [];
    }
    if (structured && status === "passed" && !evidence.length) status = "pending";
    const observationEventId = entry.stage === "local" ? input.auditEventId : undefined;
    if (status === "pending") return { item: entry.item, stage: entry.stage, status, evidenceEventIds: [],
      ...(observationEventId !== undefined && { observationEventId }) };
    return { item: entry.item, stage: entry.stage, status,
      evidenceEventIds: entry.stage === "local" ? evidence : [],
      ...(observationEventId !== undefined && { observationEventId }) };
  });
  const { stages, summary } = summarizeAcceptance(rows, structured);
  return { revision: input.acceptanceRevision, ...(input.candidate && { candidate: input.candidate.worktreeTree }),
    structured, rows, stages, summary };
}
