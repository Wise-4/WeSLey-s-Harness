import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { AcpMcpServer } from "../acp/acp-client.js";
import { actionDescriptions, actionSchemas, builtInMcpTools, historySearchTool, workerExperience,
  workerExperienceTool, type McpBridgeContract, type OrganizationAction, type TurnTools } from "../runtime/mcp-actions.js";
import { readJsonBody } from "./http-server.js";

export const myHarnessMcpName = "myharness-mcp";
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

export class McpBridge implements McpBridgeContract {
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
