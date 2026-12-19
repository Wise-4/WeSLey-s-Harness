import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, type SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { appendTurnChunk, type LiveTurn, type TurnActivity } from "../../packages/shared/src/index.js";
import { RoomRuntime } from "../../packages/server/src/runtime/room-runtime.js";
import { McpBridge } from "../../packages/server/src/transport/mcp-bridge.js";
import { Store } from "../../packages/server/src/storage/store.js";
import { rolePresets } from "../../packages/server/src/transport/role-presets.js";
import { acpEnvironment } from "../../packages/server/src/acp/launch-args.js";

const flag = "--personal-room-acp";
const run = promisify(execFile);

async function fixture() {
  const sessionId = randomUUID();
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion }))
    .onRequest(methods.agent.session.new, () => ({ sessionId,
      modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }] } }))
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
      if (prompt.endsWith("CRASH")) {
        process.stderr.write("discard-me " + "x".repeat(3000) + "\nACP_FIXTURE_FATAL: provider config failed\n", () => process.exit(23));
        await delay(10_000);
      }
      const notify = (update: SessionNotification["update"]) => client.notify(methods.client.session.update, { sessionId, update });
      const emit = (text: string, thought = false) => notify({
        sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk", content: { type: "text", text },
      });
      await emit("开始检查", true);
      await emit("阶段说明");
      for (let i = 0; i < 39; i++) {
        const name = ["Grep", "MultiEdit", "run_command"][i % 3]!;
        await notify({ sessionUpdate: "tool_call", toolCallId: `tool-${i}`, status: "pending", name, title: name, kind: "other" });
        await notify({ sessionUpdate: "tool_call_update", toolCallId: `tool-${i}`, status: "completed" });
      }
      await emit("再次思考", true);
      await emit("已准备。@alpha 请确认。");
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  let live: LiveTurn = { roleId: "role", turnId: "turn", startedAt: 0, lastSeq: 0, text: "", thought: "", tool: [], configOptions: [] };
  for (let i = 0; i < 505; i++) {
    live = appendTurnChunk(live, { ...live, channel: "tool", delta: "", toolUpdate: { id: String(i), updatedAt: i, title: "View" } }, i);
  }
  live = appendTurnChunk(live, { ...live, channel: "tool", delta: "", previousToolCategory: "read",
    toolUpdate: { id: "0", updatedAt: 506, title: "Write" } }, 506);
  assert.equal(live.toolActivity?.length, 500);
  assert.equal(live.blocks?.length, 500);
  assert.equal(live.toolCount, 505);
  assert.deepEqual(live.toolCounts, { read: 504, edit: 1, command: 0, other: 0 });

  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-personal-room-")));
  const repo = join(root, "repo");
  await run("git", ["init", "--initial-branch=main", "--template=", repo]);
  await writeFile(join(repo, "sample.txt"), "original\n");
  await run("git", ["-C", repo, "add", "sample.txt"]);
  await run("git", ["-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c",
    "commit.gpgsign=false", "commit", "-m", "Initial example"]);
  const store = new Store(join(root, "state.sqlite"));
  const bridge = new McpBridge();
  // This adapter exchanges only ACP turns. It never opens the advertised MCP endpoint.
  bridge.setBaseUrl("http://127.0.0.1");
  const runtime = new RoomRuntime(store, root, bridge);
  try {
    const workspace = await runtime.registerWorkspace({ name: "fixture", repoRoot: repo });
    const role = await runtime.putRole({ handle: "alpha", displayName: "Alpha", rolePrompt: "", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), flag] });
    async function ask(suffix: string) {
      const room = runtime.createRoom(workspace.id, suffix);
      await runtime.sendMessage(room.id, { text: "@alpha " + suffix });
      assert.equal((await runtime.readRoom(room.id, false)).taskState.inboxGroup, "running");
      const end = Date.now() + 25_000;
      for (;;) {
        const view = await runtime.readRoom(room.id, false);
        if (!view.hasActiveJob) return view;
        assert(Date.now() < end, suffix);
        await delay(20);
      }
    }
    const view = await ask("FLOW");
    const replies = view.events.filter(({ kind }) => kind === "agent_message");
    assert.equal(replies.length, 1, JSON.stringify(view.events));
    assert.equal(replies[0]!.actorId, role.id);
    const { activity } = replies[0]!.payload as { activity: TurnActivity };
    assert.equal(activity.toolCount, 39);
    assert.deepEqual(activity.toolCounts, { read: 13, edit: 13, command: 13, other: 0 });
    assert.deepEqual(activity.blocks?.map(({ type }) => type), ["thought", "text", ...Array(39).fill("tool"), "thought", "text"]);
    assert.match(replies[0]!.contentText!, /^阶段说明\n\n已准备/u);
    const crash = await ask("CRASH");
    const diagnosis = crash.events.findLast(({ kind }) => kind === "paused")?.contentText;
    assert.match(diagnosis ?? "", /ACP_FIXTURE_FATAL: provider config failed/u);
    assert(!diagnosis!.includes("discard-me"));
    const model = { id:"model",key:"model",name:"Model",currentValue:"one",options:[{value:"one",name:"One"}] };
    store.roomEvents.appendEvent(view, { kind:"agent_message",actorType:"agent",actorId:role.id,contentText:"private answer",
      payload:{configOptions:[model,{key:"mode",currentValue:"edit"}],activity:{thought:"private detail"}} });
    assert.deepEqual(store.roles.recentRoleOptions(role.acpCommand,role.acpArgs),
      [{roleId:role.id,profileVersion:1,configOptions:[model]}]);
    assert.deepEqual(store.roles.recentRoleOptions(role.acpCommand,[]),[]);
    store.roles.putRole({...role,profileVersion:2});
    assert.deepEqual(store.roles.recentRoleOptions(role.acpCommand,role.acpArgs),[]);
    store.roomEvents.appendEvent(view, { kind:"agent_message",actorType:"agent",actorId:role.id,payload:{profileVersion:2,configOptions:[model]} });
    assert.deepEqual(store.roles.recentRoleOptions(role.acpCommand,role.acpArgs),
      [{roleId:role.id,profileVersion:2,configOptions:[model]}]);
    const binary = join(root, process.platform === "win32" ? "codex.exe" : "codex");
    await writeFile(binary, "", { mode: 0o700 });
    const env = { PATH: root, CODEX_PATH: undefined, MYHARNESS_CODEX_EXECUTABLE: undefined };
    for (const { id, acpCommand, acpArgs } of rolePresets().filter(({ id }) => id !== "agy")) {
      assert(acpArgs[0]?.includes(join("node_modules", "@agentclientprotocol", id) + sep));
      assert(existsSync(acpArgs[0]!));
      const launch = (options: NodeJS.ProcessEnv) => acpEnvironment(acpCommand, acpArgs, { ...env, ...options });
      assert.equal(launch({}).CODEX_PATH, id === "codex-acp" ? binary : undefined);
      assert.equal(launch({ PATH: repo }).CODEX_PATH, undefined);
      assert.equal(launch({ CODEX_PATH: "explicit" }).CODEX_PATH, "explicit");
    }
    console.log("Real ACP stdio: transcript order, 39 streamed and 505 counted tools, bounded stderr, stable presets");
  } finally {
    await runtime.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === flag) await fixture();
else await verify();
