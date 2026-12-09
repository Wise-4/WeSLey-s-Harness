import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { TeamConfig } from "../../packages/shared/src/index.js";

const flag = "--short-task-fixture";

export async function installShortTaskTeam(url: string, writerRoleId: string): Promise<TeamConfig> {
  async function register(handle: string): Promise<string> {
    const result = await fetch(url + "/api/roles", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag, writerRoleId] }) });
    assert.equal(result.status, 201);
    return ((await result.json()) as { id: string }).id;
  }
  return { neonRoleId: await register("neon"), astraRoleId: await register("astra"), subagentRoleIds: [writerRoleId], maxConcurrency: 10 };
}

export async function configureTestRoom(url: string, roomId: string, team: TeamConfig) {
  const result = await fetch(url + "/api/rooms/" + roomId, { method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ team }) });
  assert.equal(result.status, 200, await result.text());
}

if (process.argv[2] === flag) {
  let endpoint = "";
  const sessionId = randomUUID();
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } } }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      const server = params.mcpServers[0];
      assert(server && "url" in server);
      endpoint = server.url;
      return { sessionId, modes: { currentModeId: "readonly", availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
    })
    .onRequest(methods.agent.session.setMode, () => ({}))
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
      // Tool discovery also checks the turn-specific capability binding.
      async function rpc(method: string, data: object) {
        const response = await fetch(endpoint, { method: "POST", headers: {
          "content-type": "application/json", accept: "application/json, text/event-stream",
        }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: data }) });
        assert.equal(response.status, 200);
        const body = await response.json() as { error?: unknown; result: { isError?: boolean; tools?: {name:string}[] } };
        assert(!body.error && !body.result.isError, JSON.stringify(body));
        return body.result;
      }
      const tools = (await rpc("tools/list", {})).tools!;
      const isReview = tools.some(({ name }) => name === "review");
      const action = isReview ? { name: "review", arguments: { verdict: "approve", summary: "Verified the fixture change" } } :
        { name: "assign_small", arguments: { roleId: process.argv[3], task: prompt.trim().split("\n\n").at(-1),
          test: { command: "git", args: ["diff", "--check"] } } };
      await rpc("tools/call", action);
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: isReview ? "Verified" : "Dispatched" },
      } });
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}
