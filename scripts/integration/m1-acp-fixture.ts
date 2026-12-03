import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream, type ToolCall, type ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";

const [, , role, outsideFile, testSymlink] = process.argv;
assert(role === "reviewer" || role === "writer" || role === "auditor");
assert(outsideFile);

let sessionId: string;
let cwd: string;
const connection = agent()
  .onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion,
    agentCapabilities: { mcpCapabilities: { http: true } },
    agentInfo: { name: "m1-acp-fixture", version: "1.0.0" },
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    assert(params.mcpServers.some(({ name }) => name === "myharness-mcp"));
    sessionId = randomUUID();
    cwd = params.cwd;
    return {
      sessionId,
      modes: {
        currentModeId: role === "writer" ? "edit" : "readonly",
        availableModes: [{ id: "readonly", name: "Read-only" }, { id: "edit", name: "Edit" }],
      },
    };
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    assert.equal(params.sessionId, sessionId);
    const text = params.prompt.map((block) => block.type === "text" ? block.text : "").join("");
    const context = /<room_delta>\n([\s\S]*?)\n<\/room_delta>\n\n([\s\S]*)$/.exec(text);
    assert(context, "The daemon should send its pinned room context to the real ACP session");
    const [, roomDelta, question] = context;
    const decisions: Record<string, string> = {};

    async function ask(
      label: string,
      detail: Partial<Pick<ToolCall, "title" | "kind" | "name" | "rawInput" | "locations" | "content">>,
      permission: Pick<ToolCallUpdate, "content"> = {},
    ) {
      const toolCallId = randomUUID();
      await client.notify(methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: "tool_call", toolCallId, status: "pending", title: label, ...detail },
      });
      const { outcome } = await client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: { toolCallId, ...permission },
        options: [
          { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject-once", kind: "reject_once", name: "Reject once" },
        ],
      });
      const decision = outcome.outcome === "selected" ? outcome.optionId : outcome.outcome;
      decisions[label] = decision;
      await client.notify(methods.client.session.update, {
        sessionId,
        update: { sessionUpdate: "tool_call_update", toolCallId, status: decision === "allow-once" ? "completed" : "failed" },
      });
    }

    const tracked = join(cwd, "source.txt");
    const locations = [{ path: tracked }];
    const updateDiff = { type: "diff" as const, path: tracked, oldText: "original\n", newText: "updated\n", _meta: { kind: "update" } };
    let reply: string;
    if (role === "auditor") {
      reply = "AUDIT_PASS";
    } else if (role === "reviewer" && question === "Readonly first question") {
      await ask("registered-mcp", {
        kind: "other", name: "mcp_myharness-mcp_search_project_memory", rawInput: { query: "空表" },
      });
      await ask("readonly-read", {
        kind: "read", name: "read_file", locations: [{ path: tracked }], rawInput: { file_path: tracked },
      });
      await ask("readonly-edit", {
        kind: "edit", name: "replace", locations: [{ path: tracked }], rawInput: { file_path: tracked },
      });
      await ask("readonly-delete", {
        kind: "delete", name: "delete_files", locations: [{ path: tracked }], rawInput: { file_path: tracked },
      });
      await ask("readonly-diff", { kind: "other", name: "apply_patch", locations, content: [updateDiff] });
      reply = JSON.stringify({ sessionId, decisions, answer: "First readonly answer" });
    } else if (role === "reviewer") {
      assert.equal(question, "Readonly second question");
      reply = JSON.stringify({ sessionId, roomDelta });
    } else {
      await ask("edit-read", {
        kind: "read", name: "read_file", locations: [{ path: tracked }], rawInput: { file_path: tracked },
      });
      await ask("edit-write", {
        kind: "edit", name: "replace", rawInput: { file_path: "source.txt" },
      });
      await ask("node-test", {
        kind: "execute", name: "run_shell_command", rawInput: { command: "node --test test.mjs", cwd },
      });
      await ask("agy-node-test", {
        kind: "execute", name: "run_command",
        rawInput: { CommandLine: "node --test test.mjs", WaitMsBeforeAsync: 5000, toolSummary: "Run fixture tests" },
      });
      await ask("outside-absolute", {
        kind: "read", name: "read_file", locations: [{ path: outsideFile }], rawInput: { file_path: outsideFile },
      });
      await ask("outside-relative", {
        kind: "edit", name: "replace", rawInput: { file_path: relative(cwd, outsideFile) },
      });
      if (testSymlink === "1") {
        const linked = join(cwd, "linked.txt");
        assert((await lstat(linked)).isSymbolicLink());
        await ask("outside-symlink", {
          kind: "read", name: "read_file", locations: [{ path: linked }], rawInput: { file_path: linked },
        });
      }
      await ask("recursive-delete", {
        kind: "execute", name: "run_shell_command", rawInput: { command: "rm -rf scratch", cwd },
      });
      await ask("git-push", {
        kind: "execute", name: "run_shell_command", rawInput: { command: "git push", cwd },
      });
      await ask("opaque-shell", {
        kind: "execute", name: "run_shell_command", rawInput: { command: "node --test test.mjs && echo fixture", cwd },
      });
      await ask("agy-opaque-shell", {
        kind: "execute", name: "run_command",
        rawInput: { CommandLine: "node --test test.mjs && echo fixture", WaitMsBeforeAsync: 5000, toolSummary: "Run fixture tests" },
      });

      const codexEdit = { title: "Editing files", kind: "edit" as const, locations };
      await ask("codex-update", codexEdit, { content: [updateDiff] });
      await ask("codex-missing-diff", codexEdit);
      await ask("codex-delete", { ...codexEdit, content: [{ ...updateDiff, newText: "", _meta: { kind: "delete" } }] });
      await ask("codex-rename-outside", codexEdit, { content: [{ ...updateDiff, path: outsideFile }] });
      await ask("unknown-local-tool", { kind: "other", name: "fixture_info", rawInput: { query: "local fixture" } });
      if (decisions["edit-write"] === "allow-once" && decisions["codex-update"] === "allow-once") {
        await writeFile(tracked, "updated\n");
      }
      reply = JSON.stringify({ sessionId, decisions });
    }
    await client.notify(methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } },
    });
    return { stopReason: "end_turn" };
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));

await connection.closed;
