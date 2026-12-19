import type { Delegation } from "./delegation-contract.js";

export interface ProposalOption {
  id: string;
  label: string;
  detail?: string;
}

export interface ProposalReference {
  eventId: number;
  version?: number;
  selectedOptionId?: string;
}

export interface MainlineGoal {
  title: string;
  sourceEventId: number;
  createdAt: number;
}

export interface MainlineConstraint {
  id: string;
  text: string;
  sourceEventId: number;
  kind: "constraint" | "exclusion" | "decision";
  status: "active" | "superseded";
  createdAt: number;
  replaces?: number;
}

export interface MainlineProposal extends ProposalReference {
  version: number;
  title: string;
  options?: Pick<ProposalOption, "id" | "label">[];
  unresolved?: string[];
  status: "open" | "accepted" | "superseded" | "withdrawn" | "completed";
  createdAt: number;
}

export interface MainlineReview {
  eventId: number;
  proposalEventId: number;
  proposalVersion?: number;
  roleId: string;
  verdict: "agree" | "disagree" | "uncertain";
  differences: string[];
  evidenceEventIds: number[];
  impact?: string;
  status: "open" | "adopted" | "rejected" | "superseded";
  resolution?: MainlineReviewResolution;
  createdAt: number;
}

export interface MainlineReviewResolution {
  eventId: number;
  verdict: ReviewResolutionInput["verdict"];
  summary: string;
  evidenceEventIds: number[];
  impact?: string;
  roleId: string;
  createdAt: number;
}

export interface ReviewRequestBinding {
  reviewEventId: number;
  reviewRoleId: string;
  reviewVerdict: MainlineReview["verdict"];
  astraRoleId: string;
  proposalEventId: number;
  proposalVersion: number;
  selectedOptionId?: string;
  taskSourceEventId?: number;
  mandateEpoch: number;
  mainlineRevision: number;
  mainlineKey?: string;
  evidenceEventIds: number[];
  contextEventIds: number[];
  previousResolutionEventId?: number;
  differences: string[];
  impact?: string;
}

export interface PendingConditional {
  requestEventId: number;
  proposalEventId?: number;
  proposalVersion?: number;
  selectedOptionId?: string;
  target?: { branch: string; head: string; newBranch?: string };
  premises: string[];
  allowNext: "verify_then_work" | "verify_only";
  status: "pending" | "satisfied" | "blocked" | "superseded";
  result?: { eventId: number; satisfied: boolean };
  createdAt: number;
}

export interface MainlineAuthorization {
  requestEventId: number;
  taskSourceEventId?: number;
  proposalEventId?: number;
  selectedOptionId?: string;
  status: "active" | "completed" | "withdrawn" | "superseded";
  createdAt: number;
}

/** Room-level anchor shared by Astra, Neon, restarts and side conversations. */
export interface RoomMainline {
  revision: number;
  goal?: MainlineGoal;
  constraints: MainlineConstraint[];
  proposal?: MainlineProposal;
  reviews: MainlineReview[];
  authorization?: MainlineAuthorization;
  pendingConditional?: PendingConditional;
  updatedAt: number;
  updatedEventId?: number;
}

export interface WorkProposedPayload {
  summary?: string;
  externalHistory?: true;
  taskSourceEventId?: number;
  requestEventId?: number;
  sourceEventIds?: number[];
  roleId?: string;
  astraRoleId?: string;
  worktree?: string;
  baseBranch?: string;
  newBranch?: string;
  delegation?: Delegation;
  goal?: string;
  basedOnEventId?: number;
  options?: ProposalOption[];
  selectedOptionId?: string;
  unresolved?: string[];
  constraints?: string[];
  proposalVersion?: number;
  status?: MainlineProposal["status"];
  supersededBy?: number;
  scope?: "dialogue" | "formal";
}

export interface ProposalReviewInput {
  proposalEventId: number;
  proposalVersion?: number;
  verdict: "agree" | "disagree" | "uncertain";
  differences?: string[];
  evidenceEventIds?: number[];
  impact?: string;
}

export interface ReviewResolutionInput {
  verdict: "adopt" | "reject" | "insufficient";
  evidenceEventIds?: number[];
  impact?: string;
}

export type WorkAudit = (import("./engineering.js").EngineeringAudit & { stage?: undefined })
  | (ProposalReviewInput & { stage: "proposal_review"; roleId: string })
  | (ReviewResolutionInput & {
    stage: "review_resolution"; roleId: string; reviewEventId: number; proposalEventId: number;
    proposalVersion: number; evidenceEventIds: number[]; impact?: string; taskSourceEventId?: number; previousResolutionEventId?: number;
  })
  | { stage: "condition_check"; satisfied: boolean; detail: string; proposalEventId: number; evidenceEventIds: number[] };

export interface WorkIntentContext {
  roleHandle?: string;
  proposal?: {
    eventId?: number;
    version?: number;
    selectedOptionId?: string;
    options?: readonly ProposalOption[];
  };
  hasActiveWork?: boolean;
  newerConversation?: boolean;
}

export type WorkIntentKind =
  | "authorize"
  | "revise"
  | "supplement"
  | "readonly"
  | "consult"
  | "conditional"
  | "stop"
  | "switch_mainline"
  | "none";

export interface WorkIntent {
  kind: WorkIntentKind;
  optionId?: string;
  optionUnresolved?: boolean;
  constraints: string[];
  readOnly: boolean;
  conditional?: { premises: string[] };
  worktree?: string;
  cancelProposal?: boolean;
  quoteOnly?: boolean;
}

function cleanOptionLabel(value: string) {
  return value.replace(/\*\*/gu, "").replace(/^[`"'“”‘’「」『』]+|[`"'“”‘’「」『』]+$/gu, "").trim();
}

// 只认同一份原文里的显式编号。Markdown 表格按行解析，行内 A/B 先分段再取正文。
export function extractProposalOptions(text: string): ProposalOption[] | undefined {
  const options = new Map<string, ProposalOption>();
  let previous: ProposalOption | undefined;
  for (const part of text.split(/\r?\n|[；;](?=\s*(?:\*\*)?(?:方案|选项)?\s*[a-z][.、:：)）])/iu)) {
    const row = part.trim().replace(/\*\*/gu, "");
    const cells = row.startsWith("|") ? row.slice(1).split("|") : [row.replace(/^[-*•]\s*/u, "")];
    const match = /^\s*(?:方案|选项)?\s*([a-z])\s*[.、:：)）]\s*(.+)$/iu.exec(cells[0]!);
    if (!match) {
      if (previous && row && /^\s/u.test(part)) previous.detail = proposalOptionDetail(previous) + "\n" + row;
      else previous = undefined;
      continue;
    }
    const id = match[1]!.toUpperCase();
    const detail = [match[2]!, ...cells.slice(1)].map(cleanOptionLabel).filter(Boolean).join("；");
    const label = cleanOptionLabel(match[2]!).slice(0, 160);
    previous = { id, label, ...(detail !== label && { detail }) };
    if (label && !options.has(id)) options.set(id, previous);
    if (cells.length > 1) previous = undefined;
  }
  return options.size >= 2 ? [...options.values()] : undefined;
}

export function resolveProposalOption(options: readonly ProposalOption[] | undefined, reference: string | undefined) {
  const id = reference?.trim().toUpperCase();
  const option = id ? options?.find(item => item.id.toUpperCase() === id) : undefined;
  return { option, ambiguous: !!id && !option };
}

export function proposalOptionDetail(option: ProposalOption): string {
  return option.detail ?? option.label;
}

export function activeMainlineConstraints(mainline?: RoomMainline) {
  return mainline?.constraints.filter(item => item.status === "active") ?? [];
}

export function mainlineSummary(mainline?: RoomMainline) {
  if (!mainline) return;
  const { revision, goal, proposal, authorization, pendingConditional: check } = mainline;
  const selectedOptionId = proposal?.status === "accepted" ? proposal.selectedOptionId : undefined;
  const constraints = activeMainlineConstraints(mainline);
  return {
    revision, goal: goal && { title: goal.title.slice(0, 120), sourceEventId: goal.sourceEventId },
    constraints: constraints.slice(-10).map(({ text, sourceEventId, kind }) => ({ text: text.slice(0, 200), sourceEventId, kind })),
    proposal: proposal && {
      eventId: proposal.eventId, version: proposal.version, title: proposal.title, status: proposal.status,
      selectedOptionId, options: proposal.options?.filter(o => !selectedOptionId || o.id === selectedOptionId)
        .slice(0, 6).map(({ id, label }) => ({ id, label: label.slice(0, 120) })),
      unresolved: proposal.unresolved?.slice(0, 6).map(item => item.slice(0, 200)),
    },
    reviews: mainline.reviews.filter(r => r.status === "open" && r.proposalEventId === proposal?.eventId).slice(-4)
      .map(({ eventId, proposalEventId, proposalVersion, roleId, verdict, differences, evidenceEventIds, impact, status, resolution }) => ({
        eventId, proposalEventId, proposalVersion, roleId, verdict, status,
        differences: differences.slice(0, 2).map(item => item.slice(0, 200)), evidenceEventIds: evidenceEventIds.slice(0, 8),
        impact: impact?.slice(0, 200), resolution: resolution && {
          eventId: resolution.eventId, verdict: resolution.verdict, summary: resolution.summary.slice(0, 320),
          evidenceEventIds: resolution.evidenceEventIds.slice(0, 8), impact: resolution.impact?.slice(0, 200), roleId: resolution.roleId,
        },
      })),
    authorization: authorization && {
      requestEventId: authorization.requestEventId, taskSourceEventId: authorization.taskSourceEventId,
      proposalEventId: authorization.proposalEventId, selectedOptionId: authorization.selectedOptionId, status: authorization.status,
    },
    pendingConditional: check && check.status !== "superseded" ? {
      requestEventId: check.requestEventId, proposalEventId: check.proposalEventId, proposalVersion: check.proposalVersion,
      selectedOptionId: check.selectedOptionId, target: check.target, premises: check.premises.map(item => item.slice(0, 200)),
      allowNext: check.allowNext, status: check.status, result: check.result && { eventId: check.result.eventId, satisfied: check.result.satisfied },
    } : undefined,
  };
}
