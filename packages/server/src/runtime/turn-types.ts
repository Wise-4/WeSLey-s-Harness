import type { LiveTurn, ReviewRequestBinding, StopTurnResult } from "@myharness/shared";
import type { AcpClient } from "../acp/acp-client.js";
import type { AcpLease } from "../acp/acp-session-pool.js";
import type { createTaskWorktree } from "../git/git-guard.js";
import type { HandoffRequest } from "./handoff.js";

export interface LiveAgent {
  client: AcpClient;
  lease: AcpLease;
  writesTask: boolean;
  controller: AbortController;
  finished: Promise<void>;
  unverified?: boolean;
  sessionId?: string;
  cancellation?: ReturnType<AcpClient["forceKillTree"]>;
  stopped?: Promise<StopTurnResult>;
}

export interface Job {
  conversationEventIds?: number[];
  handoff?: HandoffRequest;
  roomId: string;
  sourceEventId?: number;
  reviewBinding?: ReviewRequestBinding;
  deliveredEventIds?: Set<number>;
  side?: boolean;
  epoch: number;
  readOnlySide?: boolean;
  controller: AbortController;
  roleIds: Set<string>;
  agents: Map<string, LiveAgent>;
  liveTurns: Map<string, LiveTurn>;
  unverified: boolean;
  created?: Awaited<ReturnType<typeof createTaskWorktree>>;
  setupRequested?: boolean;
  protectionFailed?: boolean;
  publishingCommit?: boolean;
  finished: Promise<void>;
}
