import type { CommandSpec, StoredEventKind } from "./index.js";

/** Only public event fields are included; raw payloads and model thought blocks stay out. */
export interface WorkContextSource {
  eventId: number;
  kind: StoredEventKind;
  actorType: "human" | "agent" | "system";
  actorId: string;
  text: string;
  truncated: boolean;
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
  eventIds: number[];
  receiptReplyIds: number[];
  inputBytes: number;
  state: "provided" | "unconfirmed";
}
