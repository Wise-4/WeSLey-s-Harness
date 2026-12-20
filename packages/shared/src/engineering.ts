import type { CommandSpec, GitSnapshot } from "./primitives.js";
import type { TaskLesson } from "./task-memory.js";

export interface EngineeringCoverageItem {
  status: "passed" | "not_applicable" | "unverified";
  detail: string;
}

export interface EngineeringCoverage {
  functional: EngineeringCoverageItem;
  quality: EngineeringCoverageItem;
  performance: EngineeringCoverageItem;
}

export type AcceptanceStage = "local" | "staging" | "prod";
export type AcceptanceStatus = "pending" | "passed" | "failed" | "shelved";

/** A frozen acceptance item. Plain strings in older tasks default to the local stage. */
export interface AcceptanceItem {
  item: string;
  stage: AcceptanceStage;
}

export type AcceptanceEntry = string | AcceptanceItem;

export interface AcceptanceConclusion {
  index: number;
  status: AcceptanceStatus;
  observation: string;
  evidenceEventIds?: number[];
}

export interface EngineeringAuditItem extends AcceptanceConclusion {
  item: string;
  stage: AcceptanceStage;
}

export interface AcceptanceRow {
  item: string;
  stage: AcceptanceStage;
  status: AcceptanceStatus;
  evidenceEventIds: number[];
  /** Review observation event for local rows; never attached to non-local rows. */
  observationEventId?: number;
}

export interface AcceptanceStageSummary {
  stage: AcceptanceStage;
  total: number;
  passed: number;
  failed: number;
  shelved: number;
  pending: number;
}

export interface AcceptanceSummary {
  total: number;
  passed: number;
  failed: number;
  shelved: number;
  pending: number;
  localTotal: number;
  localPassed: number;
  blocked: boolean;
  gap?: string;
}

/** Server-derived checklist view: four display fields plus per-stage counts. */
export interface RoomAcceptanceView {
  revision: number;
  candidate?: string;
  failedVerificationEventId?: number;
  structured: boolean;
  rows: AcceptanceRow[];
  stages: AcceptanceStageSummary[];
  summary: AcceptanceSummary;
}

export interface AcceptanceFileVersion {
  tree: string;
  eventId: number;
  text: string;
}

export interface AcceptanceFileView {
  taskSourceEventId: number;
  revision: number;
  path: string;
  current: AcceptanceFileVersion;
  previous?: AcceptanceFileVersion;
  previousUnavailable?: { eventId: number; reason: "missing" | "too_large" | "unsupported" | "restricted" };
}

export const acceptanceStageLabels: Record<AcceptanceStage, string> = { local: "本地", staging: "预发布", prod: "生产" };
export const acceptanceStatusLabels: Record<AcceptanceStatus, string> = { pending: "待验", passed: "通过", failed: "失败", shelved: "搁置" };

export function normalizeAcceptance(entries: readonly AcceptanceEntry[]): AcceptanceItem[] {
  return entries.map(entry => typeof entry === "string" ? { item: entry, stage: "local" } : { item: entry.item, stage: entry.stage });
}

export function isStructuredAcceptance(entries: readonly AcceptanceEntry[]): boolean {
  return entries.some(entry => typeof entry !== "string");
}

export function summarizeAcceptance(rows: readonly AcceptanceRow[], structured: boolean): { stages: AcceptanceStageSummary[]; summary: AcceptanceSummary } {
  const stageOrder: AcceptanceStage[] = ["local", "staging", "prod"];
  const stages = stageOrder.flatMap(stage => {
    const items = rows.filter(row => row.stage === stage);
    if (!items.length) return [];
    return [{ stage, total: items.length,
      passed: items.filter(row => row.status === "passed").length,
      failed: items.filter(row => row.status === "failed").length,
      shelved: items.filter(row => row.status === "shelved").length,
      pending: items.filter(row => row.status === "pending").length }];
  });
  const local = rows.filter(row => row.stage === "local");
  const localPassed = local.filter(row => row.status === "passed").length;
  const blocked = rows.length === 0 || local.length === 0 || (structured && localPassed < local.length);
  const gaps: string[] = [];
  if (!rows.length) gaps.push("清单为空");
  else if (!local.length) gaps.push("缺少本地可验证事项");
  else if (structured && localPassed < local.length) {
    const pending = local.filter(row => row.status === "pending").length;
    const failed = local.filter(row => row.status === "failed").length;
    const shelved = local.filter(row => row.status === "shelved").length;
    if (pending) gaps.push("本地待验 " + pending + " 项");
    if (failed) gaps.push("本地失败 " + failed + " 项");
    if (shelved) gaps.push("本地搁置 " + shelved + " 项");
  }
  const count = (status: AcceptanceStatus) => rows.filter(row => row.status === status).length;
  return { stages, summary: { total: rows.length, passed: count("passed"), failed: count("failed"), shelved: count("shelved"),
    pending: count("pending"), localTotal: local.length, localPassed, blocked, ...(gaps.length && { gap: gaps.join("，") }) } };
}

export interface EngineeringAudit {
  nodeId: string;
  /** Persisted work_audit event id; older audits resolve it by task, node and revision. */
  eventId?: number;
  throughEventId?: number;
  snapshot: GitSnapshot;
  acceptanceRevision: number;
  verdict: "pass" | "revise";
  summary: string;
  findings: string[];
  coverage: EngineeringCoverage;
  /** Per-item conclusions bound to the frozen checklist and candidate; absent on older audits. */
  items?: EngineeringAuditItem[];
  /** Execution environment that produced this audit. Older audits are local. */
  environment?: "local";
}

export interface EngineeringResult {
  kind: "diagnosis" | "poc" | "change";
  lesson?: TaskLesson;
  summary: string;
  evidenceEventIds: number[];
  limitations: string[];
  experiment?: { expectation: string; observation: string; scope: string };
  acceptedAt: number;
  snapshot?: GitSnapshot;
  commit?: string;
}

export interface EngineeringState {
  stage: "understand" | "implement" | "verify" | "audit" | "accept" | "communicate";
  acceptance: AcceptanceEntry[];
  acceptanceRevision: number;
  reviewerRoleId?: string;
  verificationIntent?: {test: CommandSpec; summary: string};
  audit?: EngineeringAudit;
  /** Written before the Git ref transaction; recovery reconciles the room-owned ref before any model call. */
  publishing?: { summary: string; lesson?: TaskLesson; snapshot: GitSnapshot; verificationEventId: number; auditEventId: number; acceptanceRevision: number };
  result?: EngineeringResult;
}
