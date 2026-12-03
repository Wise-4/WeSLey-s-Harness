import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { CommandSpec, KnowledgeDocIndex, MemoryScopeFilter, MemorySectionResult, MemorySectionSelector, ScopedMemoryHit } from "@myharness/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { AcpMcpServer } from "../acp/acp-client.js";
import { readJsonBody } from "./http-server.js";

export interface TurnTools {
  handoff(target: string, summary: string, requirements?: string[]): unknown;
  search(query: string, limit?: number): unknown;
  source(eventId: number): unknown;
  listKnowledge(scope: MemoryScopeFilter, limit: number): KnowledgeDocIndex[];
  searchMemory(query: string, scope: MemoryScopeFilter, limit: number): ScopedMemoryHit[];
  readMemorySection(selector: MemorySectionSelector): MemorySectionResult | undefined;
  experiment(description: string, command?: CommandSpec): Promise<unknown>;
}

export const myHarnessMcpName = "myharness-mcp";
export const builtInMcpTools = {
  handoff: "propose_handoff",
  search: "search_project_memory",
  source: "get_memory_source",
  listKnowledge: "list_knowledge_index",
  searchMemory: "search_memory",
  readMemorySection: "read_memory_section",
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
    server.registerTool(builtInMcpTools.search, {
      description: "Search this workspace's saved plans and experiments. Use a short keyword such as 空表.",
      inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(20).optional() },
    }, ({ query, limit }) => content(tools.search(query, limit)));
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
