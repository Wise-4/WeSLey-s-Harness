import type { CommandSpec, GitSnapshot } from "./primitives.js";
import type { ExecutionNode } from "./room.js";
import type { StoredEventKind } from "./events.js";
import type { EngineeringAudit, EngineeringAuditItem, EngineeringCoverage } from "./engineering.js";
import type { MainlineReview, MainlineProposal } from "./mainline.js";

/** Only public event fields are included; raw payloads and model thought blocks stay out. */
export interface WorkContextSource {
  eventId: number;
  kind: StoredEventKind;
  actorType: "human" | "agent" | "system";
  actorId: string;
  text: string;
  truncated: boolean;
  stoppedBeforePrompt?: true;
  assignment?: Pick<ExecutionNode, "planItemKey" | "writeScope" | "dependsOn" | "rationale" | "inputs"> & { nodeId:string; base?:string };
  references?: {
    fileReferences?: Array<{ source: "repo" | "task"; path: string; project?: string }>;
    attachments?: Array<{ id: string; name: string; mimeType: string }>;
    diffReview?: { noteIds: string[]; version: string; head: string };
    sourceEventIds?: number[];
  };
  /** Structured proposal metadata survives the per-source text preview budget. */
  proposal?: Pick<MainlineProposal, "eventId" | "options" | "selectedOptionId"> & {
    version?: number; basedOnEventId?: number; status?: MainlineProposal["status"];
  };
  review?: MainlineReview;
  evidence?: {
    turnId?: string;
    nodeId?: string;
    taskSourceEventId?: number;
    head?: string;
    tree?: string;
    indexTree?: string;
    command?: CommandSpec;
    exitCode?: number;
    timedOut?: boolean;
    acceptanceRevision?: number;
    commit?: string;
    snapshot?: GitSnapshot;
    evidenceEventIds?: number[];
    limitations?: string[];
    verdict?: string;
    coverage?: EngineeringCoverage;
    kind?: "diagnosis" | "poc" | "change";
    experiment?: { expectation: string; observation: string; scope: string };
    findings?: string[];
    items?: EngineeringAuditItem[];
    environment?: EngineeringAudit["environment"];
    previousResolutionEventId?: number;
    satisfied?: boolean;
    detail?: string;
    requestEventId?: number;
    proposalVersion?: number;
    selectedOptionId?: string;
    proposalEventId?: number;
    reviewEventId?: number;
    roleId?: string;
    impact?: string;
  };
}

export interface WorkAttemptReceipt {
  replyEventId: number;
  turnId: string;
  nodeId?: string;
  roleId: string;
  taskSourceEventId: number;
  stopReason: string;
  summary: string;
  summaryTruncated: boolean;
  verification: {
    state: "recorded" | "unknown";
    eventId?: number;
    command?: CommandSpec;
    tree?: string;
    exitCode?: number;
    timedOut?: boolean;
  };
  artifact?: { eventId: number; commit: string };
}

/** A record of delivered reference data, never a statement that the agent understood it. */
export interface WorkContextDelivery {
  version: 1;
  throughEventId: number;
  requestEventId?: number;
  taskSourceEventId?: number;
  acceptanceRevision?: number;
  eventIds: number[];
  receiptReplyIds: number[];
  expandedEventIds?: number[];
  /** Retained work context only; full prompt text excludes binary media and provider-side framing. */
  inputBytes: number;
  handoffBytes?: number;
  promptTextBytes?: number;
  state: "provided" | "unconfirmed";
}
