import type { DecisionInput, EmptyFailure, HandoffReceipt } from "@myharness/shared";

export interface CollapseAllSignal { collapsed: boolean; version: number }
export type ChatDisplay = "briefing" | "timeline" | "full";
export type Decide = (input: DecisionInput) => Promise<void>;
export type OpenStage = (nodeId?: string) => void;
export type MessageFolds = Map<number, CollapseAllSignal>;

export type ProcessPayload = {
  handoff?: HandoffReceipt;
  nodeId?: string; instanceId?: string; requestEventId?: number; cardId?: string; stopReason?: string; sideDiscussion?: boolean;
  emptyFailure?: EmptyFailure; code?: number; timedOut?: boolean; signal?: string;
};

export interface TimelineSharedProps {
  onShowPlan?(): void;
  onOpenStage?: OpenStage;
  onStopTurn: (turnId: string) => void;
  stoppingTurnIds?: ReadonlySet<string>;
}
