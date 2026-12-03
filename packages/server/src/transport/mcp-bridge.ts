import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { CommandSpec } from "@myharness/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import type { AcpMcpServer } from "../acp/acp-client.js";
import { readJsonBody } from "./http-server.js";

export interface TurnTools {
  handoff(target: string, summary: string, requirements?: string[]): unknown;
  search(query: string, limit?: number): unknown;
  source(eventId: number): unknown;
  experiment(description: string, command?: CommandSpec): Promise<unknown>;
}

export const myHarnessMcpName = "myharness-mcp";
export const builtInMcpTools = {
  handoff: "propose_handoff",
  search: "search_project_memory",
  source: "get_memory_source",
  experiment: "run_experiment_in_sandbox",
} as const;
const stdioEntry = fileURLToPath(new URL("./mcp-stdio.mjs", import.meta.url));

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
