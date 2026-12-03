import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";

const run = promisify(execFile);
const role = process.argv[2];
assert(role === "writer" || role === "auditor");
const sessionId = randomUUID();
let cwd: string;
let mode = "readonly";

const peer = agent()
  .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    cwd = params.cwd;
    return {
      sessionId,
      modes: {
        currentModeId: mode,
        availableModes: [{ id: "readonly", name: "Read-only" }, { id: "edit", name: "Edit" }],
      },
    };
  })
  .onRequest(methods.agent.session.setMode, ({ params }) => {
    assert.equal(params.sessionId, sessionId);
    mode = params.modeId;
    return {};
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    assert.equal(params.sessionId, sessionId);
    const emit = (text: string) => client.notify(methods.client.session.update, {
      sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
    if (role === "auditor") {
      assert.equal(mode, "readonly");
      await emit("AUDIT_PASS");
      return { stopReason: "end_turn" };
    }

    const requests = [["verify-base"]];
    if (mode === "edit") requests.push(["verify-operand", "./package.json"], ["verify-option", "--fix"]);
    const decisions: Record<string, string> = {};
    const outputs: string[] = [];
    for (const [title, ...args] of requests) {
      const { outcome } = await client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: randomUUID(), kind: "execute", title: title!, name: "run_shell_command",
          rawInput: { command: ["node", "./scripts/verify.mjs", ...args], cwd },
        },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "deny", name: "Reject once", kind: "reject_once" },
        ],
      });
      decisions[title!] = outcome.outcome === "selected" ? outcome.optionId : outcome.outcome;
      if (decisions[title!] === "allow") {
        assert.equal(mode, "edit");
        assert.notEqual(title, "verify-option");
        const result = await run(process.execPath, ["./scripts/verify.mjs", ...args], { cwd, windowsHide: true });
        outputs.push(result.stdout.trim());
      }
    }
    if (outputs.length) await writeFile(join(cwd, "verification.txt"), outputs.join("\n") + "\n");
    await emit(JSON.stringify({ mode, decisions, outputs }));
    return { stopReason: "end_turn" };
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));

await peer.closed;
