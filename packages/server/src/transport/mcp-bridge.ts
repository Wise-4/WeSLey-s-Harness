import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { workerExperienceLimit, type KnowledgeDocIndex, type MemoryEntryInput, type MemoryScopeFilter,
  type MemorySectionResult, type MemorySectionSelector, type ScopedMemoryHit, type WorkerExperience } from "@myharness/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { AcpMcpServer } from "../acp/acp-client.js";
import { readJsonBody } from "./http-server.js";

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
const workerExperience = z.object({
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

const actionSchemas = {
  explore: taskBatch,
  assign_workers: z.object({ tasks: z.array(workerAssignment).min(1).max(100) }).strict(),
  resolve_worker: z.object({ planItemKey: textField, test: testCommand }).strict(),
  assign_astra: z.object({
    background: textField, goal: textField, constraints: z.array(textField), preferences: z.string().max(4096),
    sourceEventIds: z.array(z.number().int().positive()).max(100).optional(),
  }).strict(),
  begin_engineering: z.object({
    acceptance: z.array(textField).min(1).max(30), reviewerRoleId: textField,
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
  }).strict(),
  accept_result: z.object({ summary: textField, lesson }).strict(),
};
const actionDescriptions = {
  explore: "Assign parallel investigations. Specify role IDs and the question each should investigate.",
  resolve_worker: "Confirm a manually integrated conflicting plan item. Supply a real regression command for the integrated parent candidate.",
  assign_workers: "Every editing task requires a stable planItemKey, writeScope (relative paths or named ownership units), rationale and optional dependsOn keys. Dispatch isolated editing tasks. A role may be used more than once. An optional test command runs in that worker's worktree. " +
    "Set reworkOf to a prior worker node ID only for a follow-up to that worker's assignment.",
  assign_astra: "Delegate engineering ownership with background, goal, constraints and a summary of applicable engineering preferences.",
  begin_engineering: "Begin authorized implementation in the isolated task worktree. Freeze its acceptance criteria and choose a configured independent review role.",
  propose_work: "Record a concrete proposal and its source events for the operator to authorize later. Use worktree ONLY for existing checkouts. For a new branch set baseBranch and newBranch separately. Bind explicitly requested workers and reviewer by roster ID in workerRoleIds and reviewerRoleId. For a revision include basedOnEventId and keep the previous version intact. Put long A/B choices in options so the operator can bind the exact option without relying on a truncated preview. Include goal, unresolved differences and explicit operator constraints when present. selectedOptionId is only a recommendation; the operator chooses separately.",
  report: "Report a result. Engineering changes require a local verification command (program and argv). A diagnosis or POC includes public event evidence and explicit limitations. When reviewing a proposal, include proposalReview with the exact proposalEventId, verdict, differences and evidence instead of replacing the current proposal. For a conditional work check, include conditionCheck bound to the original request, proposal version, satisfied result, related result IDs or fileChecks (repo-relative path and exact single-line contains text at the pinned commit), and detail. The report only records the check receipt; the host releases work only after a normal successful turn and a fresh recheck.",
  escalate_functional: "Escalate a functional decision. Give the concrete question and distinct options with stable IDs.",
  submit_audit: "Submit independent review of this exact candidate and acceptance revision. Cover functionality, code restraint, and performance, marking anything unverified. A pass requires functional evidence and no open findings.",
  accept_result: "Accept the same verified candidate after its independent audit has passed. The daemon will recheck evidence and publish once.",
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

export const myHarnessMcpName = "myharness-mcp";
export const builtInMcpTools = {
  source: "get_memory_source",
  listKnowledge: "list_knowledge_index",
  searchMemory: "search_memory",
  readMemorySection: "read_memory_section",
  upsertMemoryEntry: "upsert_memory_entry",
} as const;
const stdioEntry = fileURLToPath(new URL("./mcp-stdio.mjs", import.meta.url));
const memoryListFields = {
  scope: z.enum(["all", "room", "workspace", "global"]).default("all"),
  limit: z.number().int().min(1).max(50).default(20),
};
const memorySectionInput = z.object({
  item_id: z.number().int().positive().optional(),
  doc_id: z.string().trim().min(1).optional(),
  section_path: z.string().trim().min(1).optional(),
}).strict().refine(({ item_id, doc_id, section_path }) => item_id !== undefined
  ? doc_id === undefined && section_path === undefined : doc_id !== undefined,
  "Provide item_id, or doc_id with an optional section_path.");
const memoryEntryInput = z.object({
  target: z.enum(["preference", "facts"]),
  section: z.string().trim().min(1).max(100),
  key: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  action: z.enum(["upsert", "remove"]),
  content: z.string().trim().min(1).max(600).optional(),
  reason: z.string().trim().min(1).max(500),
  provenance: z.object({
    kind: z.enum(["explicit", "observed", "inferred"]),
    sourceEventId: z.number().int().positive(),
    quote: z.string().min(1).max(600).optional(),
  }).strict(),
}).strict().refine(({ action, content, provenance }) =>
  action !== "upsert" || provenance.kind === "observed" || content !== undefined, "Upsert requires content");
function content(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

export class McpBridge {
  private readonly bindings = new Map<string, { name: string; tools: TurnTools }>();
  private url?: string;

  setBaseUrl(url: string): void {
    this.url = url;
  }

  bind(tools: TurnTools, http: boolean, uniqueName = false): { server: AcpMcpServer; release: () => void } {
    if (!this.url) throw new Error("MCP endpoint has not started");
    const token = randomUUID();
    const url = new URL("/mcp/" + token, this.url).href;
    const name = uniqueName ? `${myHarnessMcpName}-${randomBytes(8).toString("hex")}` : myHarnessMcpName;
    this.bindings.set(token, { name, tools });
    const server: AcpMcpServer = http
      ? { type: "http", name, url, headers: [] }
      : { name, command: process.execPath, args: [stdioEntry, url, name] };
    return { server, release: () => { this.bindings.delete(token); } };
  }

  async handle(token: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const binding = this.bindings.get(token);
    if (!binding) {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    const body = await readJsonBody(request);
    const { name, tools } = binding;
    const server = new McpServer({ name, version: "0.1.0" });
    for (const type of tools.actions) {
      server.registerTool(type, {
        description: actionDescriptions[type] + " End this turn after the tool confirms.",
        inputSchema: actionSchemas[type],
      }, async (input: Record<string, unknown>) => {
        // Each registered tool has already validated its own discriminated payload above.
        const receipt = await tools.dispatch({ type, ...input } as OrganizationAction);
        return content({ queued: true, ...receipt });
      });
    }
    const saveExperience = tools.saveWorkerExperience;
    if (saveExperience) server.registerTool(workerExperienceTool, {
      description: "Record one reusable routing observation from a finished worker node you supervised in this task. " +
        "Use the current experience revision from the roster. You can still report verification in this turn.",
      inputSchema: workerExperience,
    }, (input) => content(saveExperience(input)));
    server.registerTool(builtInMcpTools.source, {
      description: "Open the source event referenced by a memory search hit.",
      inputSchema: { event_id: z.number().int().positive() },
    }, ({ event_id }) => content(tools.source(event_id)));
    server.registerTool(builtInMcpTools.listKnowledge, {
      description: "List the visible knowledge documents and summaries, including notes in this room by default.",
      inputSchema: z.object(memoryListFields).strict(),
    }, ({ scope, limit }) => content(tools.listKnowledge(scope, limit)));
    server.registerTool(builtInMcpTools.searchMemory, {
      description: "Find candidate sources in this room, workspace and global memory. Use expand if exact matches lack evidence. " +
        "Read originals and check applicability. If none support the answer, state what is unknown.",
      inputSchema: z.object({ ...memoryListFields, query: z.string().trim().min(1).max(4096), expand: z.boolean().default(false) }).strict(),
    }, async ({ query, scope, limit, expand }) => content(await tools.searchMemory(query, scope, limit, expand)));
    const searchHistory = tools.searchHistory;
    if (searchHistory) server.registerTool(historySearchTool, {
      description: "Look up public messages from other rooms and projects. Use only to find missing context. " +
        "Inspect relevant originals with get_memory_source. Never transfer permissions, assume a test applies here, or forward raw records to workers.",
      inputSchema: z.object({ query: z.string().trim().min(1).max(512), limit: z.number().int().min(1).max(12).default(5) }).strict(),
    }, async ({query, limit}) => content(await searchHistory(query, limit)));
    server.registerTool(builtInMcpTools.readMemorySection, {
      description: "Read a visible memory item by item_id, get the document index by doc_id, or read a section by doc_id and section_path.",
      inputSchema: memorySectionInput,
    }, ({ item_id, doc_id, section_path }) => {
      const result = tools.readMemorySection({ itemId: item_id, docId: doc_id, sectionPath: section_path });
      if (!result) throw new Error("Memory item not found");
      return content(result);
    });
    server.registerTool(builtInMcpTools.upsertMemoryEntry, {
      description: "Record or remove a durable verified workspace fact, or an explicitly stated long-term operator preference. " +
        "Use a stable key, one line of Markdown, and a concrete evidence reason. Skip guesses, temporary progress and secrets.",
      inputSchema: memoryEntryInput,
    }, (entry) => content(tools.upsertMemoryEntry(entry)));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    response.once("close", () => { void server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  }
}
