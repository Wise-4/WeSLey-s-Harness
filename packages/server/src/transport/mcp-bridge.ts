import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { isRoleHandle, normalizeRoleHandle, type CommandSpec, type KnowledgeDocIndex, type MemoryEntryInput, type MemoryScopeFilter,
  type MemorySectionResult, type MemorySectionSelector, type ScopedMemoryHit } from "@myharness/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { AcpMcpServer } from "../acp/acp-client.js";
import { readJsonBody } from "./http-server.js";

export interface LeaderDelegationTools {
  readonlyBatch(tasks: Array<{ targetHandle: string; taskSummary: string }>): { queued: true; count: number };
  execution(writerHandle: string, auditorHandle: string, planSummary: string, checkRequirements?: string[]): { queued: true };
}

export interface TurnTools {
  handoff(target: string, summary: string, requirements?: string[]): unknown;
  source(eventId: number): unknown;
  listKnowledge(scope: MemoryScopeFilter, limit: number): KnowledgeDocIndex[];
  searchMemory(query: string, scope: MemoryScopeFilter, limit: number): ScopedMemoryHit[];
  readMemorySection(selector: MemorySectionSelector): MemorySectionResult | undefined;
  upsertMemoryEntry(input: MemoryEntryInput): { changed: boolean };
  experiment(description: string, command?: CommandSpec): Promise<unknown>;
  readonlyBatch?: LeaderDelegationTools["readonlyBatch"];
  execution?: LeaderDelegationTools["execution"];
}

export const myHarnessMcpName = "myharness-mcp";
export const builtInMcpTools = {
  handoff: "propose_handoff",
  search: "search_project_memory",
  source: "get_memory_source",
  listKnowledge: "list_knowledge_index",
  searchMemory: "search_memory",
  readMemorySection: "read_memory_section",
  upsertMemoryEntry: "upsert_memory_entry",
  delegateReadonlyBatch: "delegate_readonly_batch",
  delegateExecution: "delegate_execution",
  experiment: "run_experiment_in_sandbox",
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
}).strict().refine(({ action, content }) => action !== "upsert" || content !== undefined, "Upsert requires content");
const normalizeHandle = (handle: string) => normalizeRoleHandle(handle.replace(/^@/u, ""));
const delegationHandle = z.string().trim().refine((handle) => isRoleHandle(normalizeHandle(handle)), "Enter a role handle");
const delegationText = z.string().trim().min(1).refine((text) => !text.includes("\0"), "Null characters are not supported");
const readonlyDelegationInput = z.object({
  tasks: z.array(z.object({ target_handle: delegationHandle, task_summary: delegationText }).strict()).min(1).max(4),
}).strict().refine(({ tasks }) => new Set(tasks.map(({ target_handle }) => normalizeHandle(target_handle))).size === tasks.length,
  "Select distinct target roles");
const executionDelegationInput = z.object({
  writer_handle: delegationHandle,
  auditor_handle: delegationHandle,
  plan_summary: delegationText,
  check_requirements: z.array(delegationText).optional(),
}).strict().refine(({ writer_handle, auditor_handle }) => normalizeHandle(writer_handle) !== normalizeHandle(auditor_handle),
  "Select different writer and auditor roles");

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
    server.registerTool(builtInMcpTools.handoff, {
      description: "Queue a permitted handoff and return immediately. The room controller dispatches the next role.",
      inputSchema: {
        target_handle: z.string().min(1),
        task_summary: z.string().min(1),
        check_requirements: z.array(z.string()).optional(),
      },
    }, ({ target_handle, task_summary, check_requirements }) => content(tools.handoff(target_handle, task_summary, check_requirements)));
    const { readonlyBatch, execution } = tools;
    if (readonlyBatch) {
      server.registerTool(builtInMcpTools.delegateReadonlyBatch, {
        description: "Queue one to four distinct teammates for parallel read-only investigation. End this turn so the room can run the tasks and return their results.",
        inputSchema: readonlyDelegationInput,
      }, ({ tasks }) => content(readonlyBatch(tasks.map(({ target_handle, task_summary }) => ({
        targetHandle: normalizeHandle(target_handle), taskSummary: task_summary,
      })))));
    }
    if (execution) {
      server.registerTool(builtInMcpTools.delegateExecution, {
        description: "Queue a plan for a writer and a separate auditor. End this turn so the room can apply its plan approval policy before execution.",
        inputSchema: executionDelegationInput,
      }, ({ writer_handle, auditor_handle, plan_summary, check_requirements }) =>
        content(execution(normalizeHandle(writer_handle), normalizeHandle(auditor_handle), plan_summary, check_requirements)));
    }
    server.registerTool(builtInMcpTools.search, {
      description: "Compatibility alias for search_memory restricted to this workspace.",
      inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(20).optional() },
    }, ({ query, limit = 10 }) => content(tools.searchMemory(query, "workspace", limit)
      .map(({ scope, docId, sectionId, sectionPath, ...hit }) => hit)));
    server.registerTool(builtInMcpTools.source, {
      description: "Open the source event referenced by a memory search hit.",
      inputSchema: { event_id: z.number().int().positive() },
    }, ({ event_id }) => content(tools.source(event_id)));
    server.registerTool(builtInMcpTools.listKnowledge, {
      description: "List the visible knowledge documents and summaries, including notes in this room by default.",
      inputSchema: z.object(memoryListFields).strict(),
    }, ({ scope, limit }) => content(tools.listKnowledge(scope, limit)));
    server.registerTool(builtInMcpTools.searchMemory, {
      description: "Search the current room's notes, this workspace, and global memory. Results include IDs to read matching sections.",
      inputSchema: z.object({ ...memoryListFields, query: z.string().trim().min(1) }).strict(),
    }, ({ query, scope, limit }) => content(tools.searchMemory(query, scope, limit)));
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
    server.registerTool(builtInMcpTools.experiment, {
      description: "Run an experiment in a disposable Git worktree. For autonomous read-only checks, pass argv for " +
        "git ls-files, git diff --stat (staged snapshot against HEAD), or git show HEAD:<relative-file>. " +
        "Omit command to use the operator-approved argv, which is required for project scripts.",
      inputSchema: {
        description: z.string().min(1),
        command: z.object({ command: z.string(), args: z.array(z.string()) }).optional(),
      },
    }, async ({ description, command }) => content(await tools.experiment(description, command)));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    response.once("close", () => { void server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  }
}
