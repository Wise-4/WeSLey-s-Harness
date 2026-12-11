import type { CommandSpec, StoredEventKind } from "./index.js";

/** Only public event fields are included; raw payloads and model thought blocks stay out. */
export interface WorkContextSource {
  eventId: number;
  kind: StoredEventKind;
  actorType: "human" | "agent" | "system";
  actorId: string;
  text: string;
  truncated: boolean;
  references?: {
    fileReferences?: Array<{ source: "repo" | "task"; path: string }>;
    attachments?: Array<{ id: string; name: string; mimeType: string }>;
    diffReview?: { noteIds: string[]; version: string; head: string };
  };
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
  inputBytes: number;
  state: "provided" | "unconfirmed";
}
