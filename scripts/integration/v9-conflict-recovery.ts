import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { ExecutionNode, RoleProfile, WsEnvelope } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomEvent, type RoomRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const producers = ["p1", "p2", "p3", "p4", "p5"];
type Room = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[] };
interface Scene { worker: string; reviewer: string }
type Feedback = Pick<ExecutionNode, "id" | "goal" | "commit"> & { stage: string };
async function lines(path: string) { return (await readFile(path, "utf8").catch(() => "")).trim().split("\n").filter(Boolean); }
async function waitFile(path: string) {
  const end = Date.now() + 60000;
  while (!(await readFile(path, "utf8").catch(() => ""))) {
    assert(Date.now() < end, "Fixture barrier timed out");
    await delay(20);
  }
}

async function fixture(handle: string, root: string) {
  let cwd = "", sessionId = "", url = "", mode = "readonly";
  async function rpc(method: string, params: unknown) {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    assert.equal(response.status, 200);
    return await response.json() as { result?: { tools?: { name: string }[]; isError?: boolean }; error?: unknown };
  }
  async function call(name: string, args: unknown) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert(result.result && !result.result.isError && !result.error, JSON.stringify(result));
  }
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    cwd = params.cwd; sessionId = randomUUID();
    const server = params.mcpServers[0]; assert(server && "url" in server); url = server.url;
    return { sessionId, modes: { currentModeId: mode, availableModes: [{ id: "readonly", name: "Read" }, { id: "edit", name: "Edit" }] } };
  }).onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const scene = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
      const prompt = params.prompt.map(block => block.type === "text" ? block.text : "").join("\n");
      const tools = (await rpc("tools/list", {})).result!.tools!.map(tool => tool.name);
      if (tools.includes("begin_engineering")) {
        await call("begin_engineering", { acceptance: ["Five independent outputs and the shared file are integrated before C runs"], reviewerRoleId: scene.reviewer });
      } else if (tools.includes("assign_workers")) {
        assert.equal(mode, "edit");
        const rounds = (await lines(join(root, "main-rounds"))).length;
        await appendFile(join(root, "main-rounds"), "main\n");
        if (rounds === 0) {
          // Each producer unexpectedly touches one common generated file. Declared scopes are estimates.
          const tasks = [...producers, "c"].map(key => ({
            roleId: scene.worker, task: "Produce " + key + ".txt", planItemKey: key,
            writeScope: [key + ".txt"], dependsOn: key === "c" ? producers : [],
            rationale: key === "c" ? "Consume all reconciled outputs" : "Own one feature output",
            test: { command: process.execPath, args: ["check.mjs", key === "c" ? "consumer" : "worker", key] },
          }));
          await call("assign_workers", { tasks });
        } else if (rounds <= 4) {
          if (rounds === 1) {
            const rendered = prompt.split("\n").filter(line => line.startsWith('[{"id":'));
            const feedback = rendered.map(line => JSON.parse(line) as Feedback[]).find(nodes => nodes.some(n => n.stage === "conflict"));
            assert(feedback, "The engineering prompt has no child result summary");
            const conflicts = feedback.filter(n => n.stage === "conflict");
            assert.equal(conflicts.length, 4);
            for (const node of conflicts) assert(prompt.includes("Resolve child " + node.id) && prompt.includes(node.commit!));
            assert(prompt.includes("shared.txt"), "The original diff must be available in the prompt");
            await writeFile(join(root, "conflicts.json"), JSON.stringify(conflicts));
            await writeFile(join(root, "inspect-ready"), "ready");
            await waitFile(join(root, "resolve-release"));
          }
          const conflicts = JSON.parse(await readFile(join(root, "conflicts.json"), "utf8")) as Feedback[];
          const node = conflicts[rounds - 1]!;
          const key = node.goal!.match(/Produce (p\d)\.txt/)![1]!;
          const childValue = (await run("git", ["show", node.commit + ":" + key + ".txt"], { cwd, windowsHide: true })).stdout;
          assert.equal(childValue, key);
          await writeFile(join(cwd, key + ".txt"), childValue);
          const combined = (await readFile(join(cwd, "shared.txt"), "utf8")).trim().split(",");
          combined.push(key);
          await writeFile(join(cwd, "shared.txt"), [...new Set(combined)].sort().join(",") + "\n");
          await call("resolve_worker", { planItemKey: key, test: { command: process.execPath, args: ["check.mjs", "resolution", key] } });
          await appendFile(join(root, "resolved"), key + "\n");
        } else {
          assert.equal(await readFile(join(cwd, "shared.txt"), "utf8"), producers.join(",") + "\n");
          assert.equal(await readFile(join(cwd, "c.txt"), "utf8"), producers.join(","));
          await call("report", { kind: "change", summary: "Four text conflicts were reconciled against original child commits",
            test: { command: process.execPath, args: ["check.mjs", "consumer", "c"] } });
        }
      } else if (tools.includes("submit_audit")) {
        assert.equal(mode, "readonly");
        await call("submit_audit", { verdict: "pass", summary: "Independent review verified the complete combined output", findings: [],
          coverage: {
            functional: { status: "passed", detail: "Every producer and C retain the expected value" },
            quality: { status: "passed", detail: "Original outputs and reconciliation evidence are preserved" },
            performance: { status: "unverified", detail: "This is a correctness fixture" },
          } });
      } else if (tools.includes("accept_result")) {
        await call("accept_result", { summary: "The integrated candidate is verified" });
      } else if (handle === "worker") {
        assert.equal(mode, "edit");
        const encoded = prompt.split("\n").findLast(line => line.startsWith('{"planItemKey":'));
        assert(encoded);
        const meta = JSON.parse(encoded) as { planItemKey: string; inputs: NonNullable<ExecutionNode["inputs"]> };
        const key = meta.planItemKey;
        await appendFile(join(root, "worker-starts"), key + "\n");
        if (key === "c") {
          await waitFile(join(root, "expected-inputs.json"));
          const expected = JSON.parse(await readFile(join(root, "expected-inputs.json"), "utf8"));
          assert.deepEqual(meta.inputs, expected);
          for (const producer of producers) assert.equal(await readFile(join(cwd, producer + ".txt"), "utf8"), producer);
          assert.equal(await readFile(join(cwd, "shared.txt"), "utf8"), producers.join(",") + "\n");
          await writeFile(join(cwd, "c.txt"), producers.join(","));
          await writeFile(join(root, "consumer-inputs.json"), JSON.stringify(meta.inputs));
        } else {
          assert(producers.includes(key));
          await writeFile(join(cwd, key + ".txt"), key);
          await writeFile(join(cwd, "shared.txt"), key + "\n");
        }
      } else {
        assert.equal(handle, "neon");
      }
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recorded " + handle + " output" },
      } });
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const previous = process.env.MYHARNESS_FLOW_VERSION;
  process.env.MYHARNESS_FLOW_VERSION = "9";
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-v9-conflicts-")));
  const repo = join(root, "repo"), data = join(root, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let socket: WebSocket | undefined;
  const notices: unknown[] = [];
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true }).then(r => r.stdout.trim());
  async function api<T>(path: string, status: number, method = "GET", body?: unknown) {
    const response = await fetch(daemon!.url + "/api" + path, { method, headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text(); assert.equal(response.status, status, text);
    return JSON.parse(text) as T;
  }
  async function until<T>(get: () => Promise<T | undefined>, message: string) {
    const end = Date.now() + 100000;
    for (;;) { const result = await get(); if (result !== undefined) return result; assert(Date.now() < end, message); await delay(25); }
  }
  try {
    await mkdir(repo); await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "Harness"); await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "shared.txt"), "base\n");
    await writeFile(join(repo, "check.mjs"), [
      'import assert from "node:assert/strict"; import {readFileSync} from "node:fs";',
      'const [mode,key]=process.argv.slice(2), all=["p1","p2","p3","p4","p5"];',
      'assert.equal(readFileSync(key+".txt","utf8"),key==="c"?all.join(","):key);',
      'const shared=readFileSync("shared.txt","utf8").trim();',
      'if(mode==="worker")assert.equal(shared,key);',
      'else if(mode==="resolution")assert(shared.split(",").includes(key));',
      'else{assert.equal(shared,all.join(","));for(const p of all)assert.equal(readFileSync(p+".txt","utf8"),p);}',
      'console.log("scope verification passed");',
    ].join("\n"));
    await git("add", "--all"); await git("-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    daemon = await startDaemon(data, 0);
    const ws = await api<{ id: string }>("/workspaces", 201, "POST", { name: "Conflict fixture", repoRoot: repo });
    const roles: Record<string, string> = {};
    for (const handle of ["neon", "astra", "worker", "reviewer"]) {
      const role = await api<RoleProfile>("/roles", 201, "POST", { handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", handle, root] });
      roles[handle] = role.id;
    }
    await writeFile(join(root, "scene.json"), JSON.stringify({ worker: roles.worker!, reviewer: roles.reviewer! } satisfies Scene));
    const room = await api<Room>("/workspaces/" + ws.id + "/rooms", 201, "POST", { title: "Four recoverable text conflicts" });
    const path = "/rooms/" + room.id, view = () => api<Room>(path, 200);
    const url = new URL("/ws", daemon.url); url.protocol = "ws:"; url.searchParams.set("workspaceId", ws.id);
    socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => { socket!.addEventListener("open", () => resolve(), { once: true }); socket!.addEventListener("error", reject, { once: true }); });
    socket.addEventListener("message", event => {
      const frame = JSON.parse(String(event.data)) as WsEnvelope<{ notice?: unknown }>;
      if (frame.type === "workspace.room_activity" && frame.roomId === room.id && frame.payload.notice) notices.push(frame.payload.notice);
    });
    await api(path, 200, "PATCH", { team: { ...room.taskState.team, maxConcurrency: 3 } });
    await api(path + "/messages", 202, "POST", { text: "@astra Integrate the independent feature outputs", mode: "work" });
    await waitFile(join(root, "inspect-ready"));
    const blocked = await view();
    const conflicts = blocked.taskState.organization!.nodes.filter(n => n.workerStage === "conflict");
    assert.equal(conflicts.length, 4);
    assert.equal(blocked.taskState.organization!.decision, undefined);
    assert.equal(blocked.taskState.organization!.nodes.find(n => n.planItemKey === "c")!.workerStage, "queued");
    assert.equal((await lines(join(root, "worker-starts"))).includes("c"), false);
    for (const node of conflicts) {
      assert(node.commit);
      const patch = await api<{ files: string[]; patch: string }>(path + "/nodes/" + node.id + "/diff", 200);
      assert(patch.files.includes("shared.txt"));
      assert(patch.patch.includes("shared.txt"));
    }
    assert.equal(notices.length, 0, JSON.stringify(notices));
    const inputsReady = until(async () => {
      const current = await view();
      const nodes = current.taskState.organization!.nodes.filter(n => n.planItemKey && n.planItemKey !== "c");
      if (nodes.length !== 5 || nodes.some(n => n.workerStage !== "merged")) return;
      const expected = producers.map(key => {
        const n = nodes.find(n => n.planItemKey === key)!;
        return { planItemKey: key, nodeId: n.id, commit: n.resolution?.commit ?? n.commit! };
      });
      await writeFile(join(root, "expected-inputs.json"), JSON.stringify(expected));
      return expected;
    }, "Reconciled commits were never ready for the consumer");
    await writeFile(join(root, "resolve-release"), "continue");
    const expected = await inputsReady;
    const done = await until(async () => { const current = await view(); return !current.hasActiveJob ? current : undefined; }, "The conflict scenario did not finish");
    assert.equal(done.taskState.organization!.phase, "done", JSON.stringify(done.taskState));
    const nodes = done.taskState.organization!.nodes.filter(n => n.planItemKey);
    const resolutions = nodes.filter(n => n.resolution);
    assert.equal(resolutions.length, 4);
    assert.equal((await lines(join(root, "resolved"))).length, 4);
    assert.equal(nodes.find(n => n.planItemKey === "c")!.workerStage, "merged");
    assert.deepEqual(nodes.find(n => n.planItemKey === "c")!.inputs, expected);
    assert.deepEqual(JSON.parse(await readFile(join(root, "consumer-inputs.json"), "utf8")), expected);
    const starts = await lines(join(root, "worker-starts"));
    for (const key of [...producers, "c"]) assert.equal(starts.filter(k => k === key).length, 1);
    const store = new Store(join(data, "data.sqlite"));
    const events = store.listEvents(room.id);
    store.close();
    for (const node of resolutions) {
      assert.notEqual(node.resolution!.commit, node.commit);
      const check = events.find(e => e.id === node.resolution!.testEventId)!;
      const payload = check.payload as { code: number; tree: string; resolvedNodeId: string };
      assert.equal(payload.code, 0); assert.equal(payload.tree, node.resolution!.tree); assert.equal(payload.resolvedNodeId, node.id);
      assert.equal(await git("rev-parse", node.resolution!.commit + "^{tree}"), node.resolution!.tree);
      assert(expected.some(input => input.nodeId === node.id && input.commit === node.resolution!.commit));
    }
    assert.equal(events.filter(e => e.kind === "decision_requested").length, 0);
    assert.equal(events.filter(e => e.kind === "briefing").length, 1);
    assert.equal(events.filter(e => e.kind === "technical_result").length, 1);
    assert(events.filter(e => e.kind === "agent_message" && e.actorId !== roles.neon).every(e => (e.payload as { audience?: string }).audience === "progress"));
    await until(async () => notices.length ? true : undefined, "Final delivery notice was not observed");
    assert.equal(notices.length, 1, JSON.stringify(notices));
    console.log("PASS four real Git text conflicts, visible original diffs, Astra reconciliation checks, exact parent-resolution inputs for C, each worker once, zero decision cards and one final briefing/notice");
  } finally {
    socket?.close();
    await daemon?.close();
    if (previous === undefined) delete process.env.MYHARNESS_FLOW_VERSION; else process.env.MYHARNESS_FLOW_VERSION = previous;
    await rm(root, { recursive: true, force: true });
  }
}
if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else await verify();

