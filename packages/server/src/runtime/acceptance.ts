import type { AcceptanceConclusion, AcceptanceEntry, AcceptanceRow, AcceptanceStatus, EngineeringAudit,
  EngineeringAuditItem, GitSnapshot, RoomAcceptanceView } from "@myharness/shared";
import { isStructuredAcceptance, normalizeAcceptance, summarizeAcceptance } from "@myharness/shared";
import type { RoomEvent, Store } from "../storage/store.js";

const localEnvironment = "local";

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
  snapshot?: GitSnapshot;
  exitCode?: number;
  code?: number;
  timedOut?: boolean;
  verdict?: string;
  environment?: string;
}

/** Only real, same-room events bound to this task, candidate and revision can support an item. */
function usableEvidence(event: RoomEvent | undefined, context: AcceptanceEvidenceContext,
  status: AcceptanceStatus): boolean {
  if (!event || event.roomId !== context.roomId || context.taskSourceEventId === undefined) return false;
  if (event.kind !== "test_result" && event.kind !== "work_audit") return false;
  const payload = event.payload as EvidencePayload | undefined;
  if (!payload || payload.taskSourceEventId !== context.taskSourceEventId) return false;
  if (payload.acceptanceRevision !== context.acceptanceRevision) return false;
  if ((payload.environment ?? localEnvironment) !== localEnvironment) return false;
  if (event.kind === "test_result") {
    if (payload.tree !== context.candidate.worktreeTree) return false;
    const code = payload.exitCode ?? (payload.timedOut ? -1 : payload.code);
    return status !== "passed" || (!payload.timedOut && code === 0);
  }
  if (!payload.snapshot || !sameSnapshot(payload.snapshot, context.candidate)) return false;
  return status !== "passed" || payload.verdict === "pass";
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
    for (const id of cited) {
      if (frozen.stage !== "local") throw new Error("预发布/生产事项不能复用本地证据。");
      const key = id + ":" + item.status;
      let valid = checked.get(key);
      if (valid === undefined) {
        valid = usableEvidence(input.store.roomEvents.getEvent(input.context.workspaceId, id), input.context, item.status);
        checked.set(key, valid);
      }
      if (!valid) {
        throw new Error("证据事件 #" + id + " 不是本房间、本版本候选的真实 work_audit 或 test_result，不能作为验收依据。");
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

/** Final acceptance gate: structured local items must be passed with bound evidence. Legacy checklists keep their path. */
export function checklistAcceptanceError(input: {
  acceptance: AcceptanceEntry[];
  audit: EngineeringAudit;
  auditEventId?: number;
}): string | undefined {
  if (!isStructuredAcceptance(input.acceptance)) return undefined;
  const checklist = normalizeAcceptance(input.acceptance);
  if (!checklist.length) return "验收清单为空，不能验收放行。";
  if (!checklist.some(entry => entry.stage === "local")) return "本地验收至少需要一项可验证事项。";
  if (!input.audit.items?.length) return "当前候选缺少逐项验收结论。";
  const conclusions = new Map(input.audit.items.map(item => [item.index, item]));
  const blocked = checklist.flatMap((entry, index) => entry.stage === "local" && conclusions.get(index)?.status !== "passed" ? [index] : []);
  if (blocked.length) return "本地必选事项未全部通过，不能验收放行：" + blocked.map(index => "第 " + (index + 1) + " 项").join("、");
  if (!input.auditEventId) {
    const lacking = checklist.flatMap((entry, index) => entry.stage === "local" &&
      !conclusions.get(index)?.evidenceEventIds?.length ? [index] : []);
    if (lacking.length) return "本地必选事项缺少本版证据，不能验收放行：" + lacking.map(index => "第 " + (index + 1) + " 项").join("、");
  }
  return undefined;
}

/**
 * Derive the four-field checklist for room.mainlineView from the persisted review event.
 * Evidence validity is settled when the audit is accepted and stored; projection only compares
 * versions/snapshots and never queries per item. Old checklists and old audits stay pending.
 */
export function buildAcceptanceView(input: {
  acceptance: AcceptanceEntry[];
  acceptanceRevision: number;
  audit?: EngineeringAudit;
  candidate?: GitSnapshot;
  auditEventId?: number;
}): RoomAcceptanceView {
  const checklist = normalizeAcceptance(input.acceptance);
  const structured = isStructuredAcceptance(input.acceptance);
  const audit = input.audit;
  const valid = !!audit && !!input.candidate && audit.acceptanceRevision === input.acceptanceRevision &&
    sameSnapshot(audit.snapshot, input.candidate);
  const conclusions = valid && audit?.items?.length ? new Map(audit.items.map(item => [item.index, item])) : undefined;
  const rows: AcceptanceRow[] = checklist.map((entry, index) => {
    const conclusion = conclusions?.get(index);
    if (!valid || !conclusion || conclusion.item !== entry.item || conclusion.stage !== entry.stage) {
      return { item: entry.item, stage: entry.stage, status: "pending", evidenceEventIds: [] };
    }
    let status: AcceptanceStatus = conclusion.status;
    if (entry.stage !== "local" && (status === "passed" || status === "failed")) status = "pending";
    if (status === "pending") return { item: entry.item, stage: entry.stage, status, evidenceEventIds: [] };
    const evidence = [...new Set([...(input.auditEventId ? [input.auditEventId] : []),
      ...(entry.stage === "local" ? conclusion.evidenceEventIds ?? [] : [])])];
    if (status === "passed" && !evidence.length) status = "pending";
    return { item: entry.item, stage: entry.stage, status, evidenceEventIds: status === "pending" ? [] : evidence };
  });
  const { stages, summary } = summarizeAcceptance(rows, structured);
  return { revision: input.acceptanceRevision, ...(input.candidate && { candidate: input.candidate.worktreeTree }),
    structured, rows, stages, summary };
}
