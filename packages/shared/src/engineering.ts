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

export interface EngineeringAudit {
  nodeId: string;
  throughEventId?: number;
  snapshot: GitSnapshot;
  acceptanceRevision: number;
  verdict: "pass" | "revise";
  summary: string;
  findings: string[];
  coverage: EngineeringCoverage;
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
  acceptance: string[];
  acceptanceRevision: number;
  reviewerRoleId?: string;
  verificationIntent?: {test: CommandSpec; summary: string};
  audit?: EngineeringAudit;
  /** Written before the Git ref transaction; recovery reconciles the room-owned ref before any model call. */
  publishing?: { summary: string; lesson?: TaskLesson; snapshot: GitSnapshot; verificationEventId: number; auditEventId: number; acceptanceRevision: number };
  result?: EngineeringResult;
}
