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
import type { RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { prepareWorkContext } from "../../packages/server/src/runtime/work-context.js";
import { Store, type RoomEvent, type RoomRecord } from "../../packages/server/src/storage/store.js";

interface Scene { worker: string; reviewer: string }
type Room = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[]; liveTurns: Array<{ roleId: string }> };
const run = promisify(execFile);

async function waitFile(path: string) {
  const until = Date.now() + 60000;
  while (!(await readFile(path, "utf8").catch(() => ""))) {
    assert(Date.now() < until, "Timed out awaiting fixture barrier");
    await delay(20);
  }
}
async function lines(path: string) {
  return (await readFile(path, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
}
function assignment(worker: string, key: string) {
  return {
    roleId: worker, task: "Produce " + key + ".txt", planItemKey: key,
    writeScope: [key + ".txt"], dependsOn: key === "c" ? ["a", "b"] : [],
    rationale: key === "c" ? "Consume the two verified upstream files" : "Write one independent file",
    test: { command: process.execPath, args: ["check.mjs", key] },
  };
}

async function fixture(handle: string, root: string) {
  let cwd = "";
  let mode = "readonly";
  let sessionId = "";
  let url = "";
  async function rpc(method: string, params: unknown) {
    const response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    return await response.json() as { result?: { tools?: { name: string }[]; isError?: boolean }; error?: unknown };
  }
  async function call(name: string, args: unknown, succeeds = true) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert.equal(!!result.result && !result.result.isError && !result.error, succeeds, JSON.stringify(result));
  }
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    cwd = params.cwd; sessionId = randomUUID();
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    url = server.url;
    return { sessionId, modes: { currentModeId: mode,
      availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
  }).onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const scene = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
      const tools = (await rpc("tools/list", {})).result!.tools!.map(tool => tool.name);
      const prompt = params.prompt.map(block => block.type === "text" ? block.text : "").join("\n");
      let answer = "Completed " + handle;
      if (handle === "neon" && tools.includes("assign_workers")) {
        assert.equal(mode, "edit");
        assert(!tools.includes("accept_result") && !tools.includes("begin_engineering"));
        const original = assignment(scene.worker, "b");
        const changed = prompt.trimEnd().endsWith("RESUBMIT_CHANGED");
        await call("assign_workers", { tasks: [{ ...original, ...(changed && { task: "A different task for the same key" }) }] }, !changed);
        await appendFile(join(root, "neon-results"), changed ? "changed rejected\n" : "same accepted\n");
        answer = changed ? "Changed arguments were rejected" : "The existing work item was reused";
      } else if (tools.includes("begin_engineering")) {
        assert.equal(handle, "astra");
        assert.equal(mode, "edit");
        await call("begin_engineering", { acceptance: ["a and b are independently verified; c consumes both exactly once"], reviewerRoleId: scene.reviewer });
      } else if (tools.includes("assign_workers")) {
        assert.equal(handle, "astra");
        assert.equal(mode, "edit");
        const prior = await lines(join(root, "astra-implementation"));
        await appendFile(join(root, "astra-implementation"), "turn\n");
        if (!prior.length) await call("assign_workers", { tasks: ["a", "b", "c"].map(key => assignment(scene.worker, key)) });
        else {
          assert.equal(await readFile(join(cwd, "a.txt"), "utf8"), "a");
          assert.equal(await readFile(join(cwd, "b.txt"), "utf8"), "b");
          assert.equal(await readFile(join(cwd, "c.txt"), "utf8"), "ab");
          await call("report", { kind: "change", summary: "Three verified dependency outputs",
            test: { command: process.execPath, args: ["check.mjs", "all"] } });
        }
      } else if (tools.includes("submit_audit")) {
        assert.equal(handle, "reviewer");
        assert.equal(mode, "edit");
        await call("submit_audit", {
          verdict: "pass", summary: "Independent review confirmed the dependency outputs", findings: [],
          coverage: {
            functional: { status: "passed", detail: "All three files contain the expected dependent values" },
            quality: { status: "passed", detail: "Only three assigned files changed" },
            performance: { status: "unverified", detail: "No performance comparison is claimed" },
          },
        });
      } else if (tools.includes("accept_result")) {
        assert.equal(handle, "astra");
        await call("accept_result", { summary: "A and B were preserved and C consumed their verified outputs" });
      } else if (handle === "worker") {
        assert.equal(mode, "edit");
        const metaLine = prompt.split("\n").findLast(line => line.startsWith('{"planItemKey":'));
        assert(metaLine, prompt);
        const meta = JSON.parse(metaLine) as { planItemKey: string; inputs: Array<{ planItemKey: string; nodeId: string; commit: string }> };
        const key = meta.planItemKey;
        const count = (await lines(join(root, key + "-starts"))).length + 1;
        await appendFile(join(root, key + "-starts"), cwd + "\n");
        await appendFile(join(root, "workers-started"), key + "\n");
        if (key === "a") {
          await waitFile(join(root, "release-a"));
          await writeFile(join(cwd, "a.txt"), "a");
        } else if (key === "b") {
          await waitFile(join(root, "release-b"));
          await writeFile(join(cwd, "b.txt"), count === 1 ? "fails independent test" : "b");
        } else {
          assert.equal(key, "c");
          await waitFile(join(root, "expected-inputs.json"));
          const expected = JSON.parse(await readFile(join(root, "expected-inputs.json"), "utf8")) as typeof meta.inputs;
          assert.deepEqual(meta.inputs, expected);
          const a = await readFile(join(cwd, "a.txt"), "utf8");
          const b = await readFile(join(cwd, "b.txt"), "utf8");
          assert.equal(a, "a"); assert.equal(b, "b");
          await writeFile(join(cwd, "c.txt"), a + b);
          await writeFile(join(root, "observed-c-inputs.json"), JSON.stringify(meta.inputs));
        }
      } else {
        assert.equal(handle, "neon");
        assert.equal(mode, "readonly");
        answer = "The three outputs were accepted after recovery.";
      }
      await client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
      });
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const previousFlow = process.env.MYHARNESS_FLOW_VERSION;
  process.env.MYHARNESS_FLOW_VERSION = "9";
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-v9-work-plan-")));
  const repo = join(root, "repo"), target = join(root, "feature-checkout"), data = join(root, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
  async function api<T>(path: string, status: number, method = "GET", body?: unknown) {
    const response = await fetch(daemon!.url + "/api" + path, { method, headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text(); assert.equal(response.status, status, path + " " + text);
    return JSON.parse(text) as T;
  }
  async function until<T>(get: () => Promise<T | undefined>, message: string): Promise<T> {
    const end = Date.now() + 80000;
    for (;;) { const value = await get(); if (value !== undefined) return value; assert(Date.now() < end, message); await delay(25); }
  }
  try {
    await mkdir(repo); await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "Harness"); await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "main.txt"), "original");
    await git("add", "--all"); await git("-c", "commit.gpgsign=false", "commit", "-m", "base");
    const mainHead = (await git("rev-parse", "HEAD")).stdout.trim();
    await git("worktree", "add", "-b", "feat/existing", target);
    const targetGit = (...args: string[]) => run("git", args, { cwd: target, windowsHide: true });
    await writeFile(join(target, "check.mjs"), [
      'import assert from "node:assert/strict"; import {readFileSync} from "node:fs";',
      'const keys=process.argv[2]==="all"?["a","b","c"]:[process.argv[2]];',
      'for(const key of keys)assert.equal(readFileSync(key+".txt","utf8"),key==="c"?"ab":key);',
      'console.log("dependency check passed");',
    ].join("\n"));
    await targetGit("add", "--all"); await targetGit("-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    const targetHead = (await targetGit("rev-parse", "HEAD")).stdout.trim();
    await writeFile(join(repo, "main.txt"), "local edit to preserve");
    daemon = await startDaemon(data, 0);
    const ws = await api<{ id: string; defaultBranch: string }>("/workspaces", 201, "POST", { name: "V9 plans", repoRoot: target });
    assert.equal(ws.defaultBranch, "feat/existing");
    const roles: Record<string, string> = {};
    for (const handle of ["neon", "astra", "worker", "reviewer"]) {
      const role = await api<RoleProfile>("/roles", 201, "POST", { handle, displayName: handle, rolePrompt: "",
        acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", handle, root] });
      roles[handle] = role.id;
    }
    await writeFile(join(root, "scene.json"), JSON.stringify({ worker: roles.worker!, reviewer: roles.reviewer! } satisfies Scene));
    const room = await api<Room>("/workspaces/" + ws.id + "/rooms", 201, "POST", { title: "A and B before C" });
    const path = "/rooms/" + room.id, view = () => api<Room>(path, 200);
    await api(path, 200, "PATCH", { team: { ...room.taskState.team, maxConcurrency: 2 } });
    await api(path + "/messages", 202, "POST", { text: "Build the dependency fixture", mode: "work" });
    await until(async () => (await lines(join(root, "workers-started"))).length >= 2 ? true : undefined, "A and B never overlapped");
    let active = await view();
    const nodes = () => active.taskState.organization!.nodes.filter(n => n.planItemKey);
    assert.equal(nodes().length, 3);
    assert.equal(nodes().find(n => n.planItemKey === "c")!.workerStage, "queued");
    assert.deepEqual((await lines(join(root, "workers-started"))).sort(), ["a", "b"]);

    const currentBatch = active.taskState.organization!.workerBatch!.id;
    await api(path + "/messages", 202, "POST", { text: "@neon RESUBMIT_SAME", mode: "work" });
    await until(async () => (await lines(join(root, "neon-results"))).includes("same accepted") ? true : undefined, "Neon failed to join the same plan");
    await api(path + "/messages", 202, "POST", { text: "@neon RESUBMIT_CHANGED", mode: "work" });
    await until(async () => (await lines(join(root, "neon-results"))).includes("changed rejected") ? true : undefined, "Neon failed to reject changed arguments");
    active = await view();
    assert.equal(nodes().length, 3);
    assert.equal(active.taskState.organization!.workerBatch!.id, currentBatch);
    assert.deepEqual((await lines(join(root, "workers-started"))).sort(), ["a", "b"]);

    await writeFile(join(root, "release-a"), "continue");
    active = await until(async () => { const current = await view(); return current.taskState.organization!.nodes.some(n => n.planItemKey === "a" && n.commit) ? current : undefined; }, "A did not publish");
    const firstA = active.taskState.organization!.nodes.find(n => n.planItemKey === "a")!;
    await writeFile(join(root, "release-b"), "continue");
    const paused = await until(async () => { const current = await view(); return !current.hasActiveJob ? current : undefined; }, "Failed B did not pause");
    assert.equal(paused.status, "paused", JSON.stringify(paused.taskState));
    const b = paused.taskState.organization!.nodes.find(n => n.planItemKey === "b")!;
    assert(!b.commit, "An independently failed child must not be published");
    assert.equal((await lines(join(root, "c-starts"))).length, 0);
    const source = paused.taskState.taskSourceEventId;
    await daemon.close();
    daemon = await startDaemon(data, 0);

    // C waits for this file until the recovered parent inputs have real commits.
    const inputsReady = until(async () => {
      const current = await view();
      const producers = current.taskState.organization!.nodes.filter(n => n.planItemKey === "a" || n.planItemKey === "b");
      if (producers.some(n => !n.commit || n.workerStage !== "merged")) return;
      const inputs = ["a", "b"].map(key => {
        const n = producers.find(p => p.planItemKey === key)!;
        return { planItemKey: key, nodeId: n.id, commit: n.commit! };
      });
      await writeFile(join(root, "expected-inputs.json"), JSON.stringify(inputs));
      return inputs;
    }, "Recovered A/B did not publish bound input commits");
    await api(path + "/resume", 202, "POST", {});
    const boundInputs = await inputsReady;
    const done = await until(async () => { const current = await view(); return !current.hasActiveJob ? current : undefined; }, "Recovered plan did not finish");
    assert.equal(done.taskState.organization?.phase, "done", JSON.stringify(done.taskState));
    assert.equal(done.taskState.taskSourceEventId, source);
    const finalNodes = done.taskState.organization!.nodes.filter(n => n.planItemKey);
    assert.equal(finalNodes.length, 3);
    const finalA = finalNodes.find(n => n.planItemKey === "a")!, finalB = finalNodes.find(n => n.planItemKey === "b")!, finalC = finalNodes.find(n => n.planItemKey === "c")!;
    assert.equal(finalA.id, firstA.id); assert.equal(finalA.commit, firstA.commit); assert.equal(finalB.id, b.id);
    assert.equal((await lines(join(root, "a-starts"))).length, 1);
    assert.equal((await lines(join(root, "b-starts"))).length, 2);
    assert.equal((await lines(join(root, "c-starts"))).length, 1);
    assert.deepEqual(finalC.inputs, boundInputs);
    assert.deepEqual(JSON.parse(await readFile(join(root, "observed-c-inputs.json"), "utf8")), boundInputs);
    assert(done.taskState.finalCommitSha);
    assert.equal(done.taskState.baseCommitSha, targetHead);
    const delivery = await api<{ defaultBranch: string; defaultHead: string; mode: string }>(path + "/delivery/preflight", 200);
    assert.equal(delivery.defaultBranch, "feat/existing");
    assert.equal(delivery.defaultHead, targetHead);
    assert.equal(delivery.mode, "fast_forward");
    assert.equal((await targetGit("rev-parse", "HEAD")).stdout.trim(), targetHead);
    assert.equal((await targetGit("status", "--porcelain")).stdout, "");
    assert.equal((await git("rev-parse", "HEAD")).stdout.trim(), mainHead);
    assert.equal(await readFile(join(repo, "main.txt"), "utf8"), "local edit to preserve");
    const store = new Store(join(data, "data.sqlite"));
    const bindings = store.workAssignments(room.id,store.roomEventCursor(room.id),[source!]);
    const cBinding = bindings.find(e => (e.payload as { planItemKey:string }).planItemKey === "c");
    assert.equal(cBinding?.kind,"work_inputs_bound");
    assert.deepEqual((cBinding!.payload as {inputs:unknown[]}).inputs,boundInputs);
    assert.equal(store.workAssignments(room.id,source!,[source!]).length,0);
    const childResults = store.listEvents(room.id).filter(e => e.kind === "test_result" && (e.payload as { nodeId?: string }).nodeId === b.id);
    const archivedPlan = store.getRoom(room.id)!;
    const nextRequest = store.appendEvent(archivedPlan,{kind:"human_message",actorType:"human",actorId:"operator",contentText:"Explain C's inputs from the previous job"});
    const subsequent: RoomRecord = {...archivedPlan,taskState:{...archivedPlan.taskState,taskSourceEventId:nextRequest.id,
      organization:{flowVersion:9,request:nextRequest.contentText!,phase:"neon",nodes:[],revisionCount:0,sourceEventIds:[source!]} }};
    store.updateRoom(subsequent);
    const later = prepareWorkContext(store,store.getRoom(room.id)!,{requestEventId:nextRequest.id,throughEventId:nextRequest.id});
    assert(later.delivery.eventIds.includes(cBinding!.id) && boundInputs.every(input=>later.prompt.includes(input.commit)));
    store.close();
    assert(childResults.some(e => (e.payload as { code?: number }).code !== 0));
    assert(childResults.some(e => (e.payload as { code?: number }).code === 0));
    console.log("PASS V9 A/B parallelism, shared Neon plan idempotence and changed-argument refusal, real failed gate, cold resume with A once/B twice/C once, exact input commits");
  } finally {
    await daemon?.close();
    if (previousFlow === undefined) delete process.env.MYHARNESS_FLOW_VERSION; else process.env.MYHARNESS_FLOW_VERSION = previousFlow;
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
