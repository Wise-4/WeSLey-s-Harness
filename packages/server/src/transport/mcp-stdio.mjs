import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const identity = { name: "myharness-mcp", version: "0.1.0" };
const upstream = new Client(identity);
await upstream.connect(new StreamableHTTPClientTransport(new URL(process.argv[2])));

const server = new Server(identity, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, ({ params }) => upstream.listTools(params));
server.setRequestHandler(CallToolRequestSchema, ({ params }) => upstream.callTool(params));
server.onclose = () => { void upstream.close(); };
await server.connect(new StdioServerTransport());
