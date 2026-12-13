import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { TeamConfig } from "../../packages/shared/src/index.js";
import { auditResult, roster, taskRequest, turnTools } from "./fixtures/engineering.js";

const flag = "--short-task-fixture";

export async function installShortTaskTeam(url: string, writerRoleId: string): Promise<TeamConfig> {
  const result = await fetch(url + "/api/roles", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle: "neon", displayName: "Neon", rolePrompt: "", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag] }) });
  assert.equal(result.status, 201);
  const { id } = await result.json() as { id: string };
  // The writer owns the task worktree. A separate instance of the communication role audits it.
  return { neonRoleId: id, astraRoleId: writerRoleId, subagentRoleIds: [id], maxConcurrency: 10 };
}

export async function configureTestRoom(url: string, roomId: string, team: TeamConfig) {
  const result = await fetch(url + "/api/rooms/" + roomId, { method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ team }) });
  assert.equal(result.status, 200, await result.text());
}

export async function shortTaskTurn(endpoint: string, prompt: string, edit: () => Promise<string>) {
  const { tools, call } = await turnTools(endpoint);
  if (tools.includes("assign_astra")) {
    await call("assign_astra", { background: "Fixture", goal: taskRequest(prompt), constraints: [], preferences: "" });
    return "Dispatched";
  }
  if (tools.includes("begin_engineering")) {
    const [reviewerRoleId] = roster(prompt).subagentRoleIds;
    await call("begin_engineering", { acceptance: [taskRequest(prompt)], reviewerRoleId });
    return "Accepted";
  }
  if (tools.includes("assign_workers")) {
    const summary = await edit();
    await call("report", { kind: "change", summary, test: { command: "git", args: ["diff", "--check"] } });
    return summary;
  }
  if (tools.includes("submit_audit")) {
    await call("submit_audit", auditResult(prompt, "Verified the fixture change"));
    return "Reviewed";
  }
  if (tools.includes("accept_result")) {
    await call("accept_result", { summary: "Accepted the verified fixture change" });
    return "Verified";
  }
  assert(prompt.includes("accepted result"));
  return "Fixture delivered";
}

export async function runTaskPeer(edit: (cwd: string, request: string) => Promise<string>) {
  let endpoint = "", cwd = "";
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } } }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      const server = params.mcpServers[0];
      assert(server && "url" in server);
      endpoint = server.url;
      cwd = params.cwd;
      return { sessionId: randomUUID(), modes: { currentModeId: "edit", availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
    })
    .onRequest(methods.agent.session.setMode, () => ({}))
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
      const text = await shortTaskTurn(endpoint, prompt, () => edit(cwd, taskRequest(prompt)));
      await client.notify(methods.client.session.update, { sessionId: params.sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text },
      } });
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

if (process.argv[2] === flag) await runTaskPeer(() => assert.fail("Only the designated writer may edit"));
