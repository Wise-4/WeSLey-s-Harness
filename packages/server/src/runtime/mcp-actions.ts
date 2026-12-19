import { workerExperienceLimit, type KnowledgeDocIndex, type MemoryEntryInput, type MemoryScopeFilter,
  type MemorySectionResult, type MemorySectionSelector, type ScopedMemoryHit, type WorkerExperience } from "@myharness/shared";
import { z } from "zod";
import type { AcpMcpServer } from "../acp/acp-client.js";

const textField = z.string().trim().min(1).max(16_384).refine(value => !value.includes("\0"));
const testCommand = z.object({
  command: textField, args: z.array(z.string().refine(value => !value.includes("\0"))),
  timeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
}).strict();
const taskBatch = z.object({ tasks: z.array(z.object({ roleId: textField, task: textField }).strict()).min(1) }).strict();
const workerAssignment = z.object({
  roleId: textField, task: textField, test: testCommand.optional(), reworkOf: z.uuid().optional(),
  planItemKey: z.string().trim().min(1).max(120).optional(),
  writeScope: z.array(textField).max(100).optional(),
  dependsOn: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  rationale: textField.optional(),
}).strict();
export type WorkerAssignment = z.infer<typeof workerAssignment>;
export const workerExperience = z.object({
  nodeId: z.uuid(),
  note: z.string().trim().min(1).max(workerExperienceLimit).refine(value => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)),
  expectedRevision: z.number().int().nonnegative(),
}).strict();
export type WorkerExperienceInput = z.infer<typeof workerExperience>;
export const historySearchTool = "search_history";
export const workerExperienceTool = "save_worker_experience";

const point = z.string().trim().min(1).max(320).refine(text => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text));
const lesson = z.object({
  cause: point.optional(), attempts: z.array(point).max(4).optional(), reuse: point.optional(),
  invalidWhen: z.array(point).max(4).optional(), next: point.optional(),
}).strict().optional().describe("When useful, distill the evidenced cause, failed attempts, reusable method, invalidation conditions and next check. Omit unknowns, credentials and permissions.");
const acceptanceEntry = z.union([
  textField,
  z.object({ item: textField, stage: z.enum(["local", "staging", "prod"]).default("local") }).strict(),
]);
const auditItem = z.object({
  index: z.number().int().nonnegative().max(29).describe("Zero-based index of the frozen checklist item."),
  status: z.enum(["pending", "passed", "failed", "shelved"]).describe("Observed status for this item."),
  observation: textField.describe("What you actually observed in the artifact or behavior; exit code 0 alone is not sufficient."),
  evidenceEventIds: z.array(z.number().int().positive()).max(20).optional()
    .describe("Required for passed local items: explicit IDs of real successful test_result events for this room, task, acceptance revision and candidate. Never cite this audit itself or omit evidence for a passed item."),
}).strict();

export const actionSchemas = {
  explore: taskBatch,
  assign_workers: z.object({ tasks: z.array(workerAssignment).min(1).max(100) }).strict(),
  resolve_worker: z.object({ planItemKey: textField, test: testCommand }).strict(),
  begin_engineering: z.object({
    acceptance: z.array(acceptanceEntry).min(1).max(30), reviewerRoleId: textField,
  }).strict(),
  propose_work: z.object({
    summary: textField, sourceEventIds: z.array(z.number().int().positive()).max(100).optional(),
    worktree: textField.optional(), baseBranch: textField.optional(), newBranch: textField.optional(),
    workerRoleIds: z.array(textField).min(1).max(100).optional(), reviewerRoleId: textField.optional(),
    goal: textField.optional(), basedOnEventId: z.number().int().positive().optional(),
    options: z.array(z.object({ id: z.string().trim().min(1).max(64), label: textField, detail: textField.optional() }).strict())
      .min(1).max(20).optional(),
    selectedOptionId: textField.optional(),
    unresolved: z.array(textField).max(30).optional(),
    constraints: z.array(textField).max(30).optional(),
  }).strict(),
  report: z.object({
    summary: textField, test: testCommand.optional(), lesson,
    kind: z.enum(["diagnosis", "poc", "change"]).optional(),
    evidenceEventIds: z.array(z.number().int().positive()).max(100).optional(),
    limitations: z.array(textField).max(30).optional(),
    experiment: z.object({ expectation: textField, observation: textField, scope: textField }).strict().optional(),
    proposalReview: z.object({
      proposalEventId: z.number().int().positive(),
      verdict: z.enum(["agree", "disagree", "uncertain"]),
      differences: z.array(textField).max(30).optional(),
      evidenceEventIds: z.array(z.number().int().positive()).max(50).optional(),
      impact: textField.optional(),
    }).strict().optional(),
    reviewResolution: z.object({
      verdict: z.enum(["adopt", "reject", "insufficient"]),
      evidenceEventIds: z.array(z.number().int().positive()).max(50).default([]),
      impact: textField.optional(),
    }).strict().optional(),
    conditionCheck: z.object({
      requestEventId: z.number().int().positive(),
      proposalEventId: z.number().int().positive(),
      proposalVersion: z.number().int().positive(),
      selectedOptionId: textField.optional(),
      satisfied: z.boolean(),
      evidenceEventIds: z.array(z.number().int().positive()).max(50).default([]),
      fileChecks: z.array(z.object({ path: z.string().trim().min(1).max(512),
        contains: z.string().trim().min(1).max(320).regex(/^[^\r\n\0]+$/u) }).strict()).max(12).optional(),
      detail: textField,
    }).strict().optional(),
  }).strict(),
  escalate_functional: z.object({ question: textField, options: z.array(z.object({ id: textField, label: textField }).strict()).min(2)
    .refine(opts => new Set(opts.map(opt => opt.id)).size === opts.length, "Use distinct option IDs") }).strict(),
  submit_audit: z.object({
    verdict: z.enum(["pass", "revise"]), summary: textField, findings: z.array(textField).max(50),
    coverage: z.object({
      functional: z.object({ status: z.enum(["passed", "not_applicable", "unverified"]), detail: textField }).strict(),
      quality: z.object({ status: z.enum(["passed", "not_applicable", "unverified"]), detail: textField }).strict(),
      performance: z.object({ status: z.enum(["passed", "not_applicable", "unverified"]), detail: textField }).strict(),
    }).strict(),
    items: z.array(auditItem).max(30).optional().describe("Required for structured checklists; one entry for every frozen item."),
  }).strict(),
  accept_result: z.object({ summary: textField, lesson }).strict(),
};
export const actionDescriptions = {
  explore: "Assign parallel investigations. Specify role IDs and the question each should investigate.",
  resolve_worker: "Confirm a manually integrated conflicting plan item. Supply a real regression command for the integrated parent candidate.",
  assign_workers: "Every editing task requires a stable planItemKey, writeScope (relative paths or named ownership units), rationale and optional dependsOn keys. Dispatch isolated editing tasks. A role may be used more than once. An optional test command runs in that worker's worktree. " +
    "Set reworkOf to a prior worker node ID only for a follow-up to that worker's assignment.",
  begin_engineering: "Begin authorized implementation in the isolated task worktree. Freeze the checklist and choose a configured independent review role. Prefer acceptance entries {item, stage} where stage is local, staging or prod; plain strings remain local. Split independently verifiable outcomes: separate the regression command from final user artifacts. At least one local item is required; all-staging/prod checklists are rejected before implementation. Local items are required for local acceptance; staging/prod items stay pending for later environments and are never verified locally. Keep the operator's original scope and exceptions; omit versions, commits and environment IDs because Straw binds them.",
  propose_work: "Record a concrete proposal and its source events for the operator to authorize later. Use worktree ONLY for existing checkouts. For a new branch set baseBranch and newBranch separately. Bind explicitly requested workers and reviewer by roster ID in workerRoleIds and reviewerRoleId. For a revision include basedOnEventId and keep the previous version intact. Put long A/B choices in options so the operator can bind the exact option without relying on a truncated preview. Include goal, unresolved differences and explicit operator constraints when present. selectedOptionId is only a recommendation; the operator chooses separately.",
  report: "Report a result. Engineering changes require a local verification command (program and argv). A diagnosis or POC includes public event evidence and explicit limitations. When reviewing a proposal, include proposalReview with the exact proposalEventId, verdict, differences and evidence instead of replacing the current proposal. In a directed review turn only, include reviewResolution with verdict (adopt, reject or insufficient), evidenceEventIds and optional impact; put the rationale in summary and never cite the conclusion as its own evidence. For a conditional work check, include conditionCheck bound to the original request, proposal version, satisfied result, related result IDs or fileChecks (repo-relative path and exact single-line contains text at the pinned commit), and detail. The report only records the check receipt; the host releases work only after a normal successful turn and a fresh recheck.",
  escalate_functional: "Escalate a functional decision. Give the concrete question and distinct options with stable IDs.",
  submit_audit: "Submit independent review of this exact candidate and acceptance revision. Cover functionality, code restraint, and performance, marking anything unverified. Give items for every frozen checklist item: {index, status: pending|passed|failed|shelved, observation, evidenceEventIds}. Inspect the actual files or exported artifacts; a command exiting 0 never proves artifact content by itself. For every passed local item, explicitly cite at least one real successful test_result event ID bound to this room, task, revision and candidate. Never cite this audit itself or omit evidence for a passed item. Staging and prod items cannot be passed or failed from local evidence and carry no local receipts. A pass requires all local items passed with independent evidence, functional coverage and no open findings.",
  accept_result: "Accept the same verified candidate after its independent audit has passed. The daemon rechecks the original audit event and per-item evidence before publishing once.",
};
export type OrganizationAction = {
  [K in keyof typeof actionSchemas]: {type: K} & z.infer<typeof actionSchemas[K]>
}[keyof typeof actionSchemas];

export type DispatchReceipt = void | { items: Array<{ planItemKey:string; nodeId:string }> };

export interface TurnTools {
  actions: readonly OrganizationAction["type"][];
  dispatch(action: OrganizationAction): DispatchReceipt | Promise<DispatchReceipt>;
  source(eventId: number): unknown;
  listKnowledge(scope: MemoryScopeFilter, limit: number): KnowledgeDocIndex[];
  searchMemory(query: string, scope: MemoryScopeFilter, limit: number, expand: boolean): Promise<ScopedMemoryHit[]> | ScopedMemoryHit[];
  searchHistory?(query: string, limit: number): Promise<ScopedMemoryHit[]>;
  readMemorySection(selector: MemorySectionSelector): MemorySectionResult | undefined;
  upsertMemoryEntry(input: MemoryEntryInput): { changed: boolean; pending?: boolean };
  saveWorkerExperience?(input: WorkerExperienceInput): WorkerExperience;
}

export const builtInMcpTools = {
  source: "get_memory_source",
  listKnowledge: "list_knowledge_index",
  searchMemory: "search_memory",
  readMemorySection: "read_memory_section",
  upsertMemoryEntry: "upsert_memory_entry",
} as const;

export interface McpBridgeContract {
  bind(tools: TurnTools, http: boolean, uniqueName?: boolean): { server: AcpMcpServer; release: () => void };
}
