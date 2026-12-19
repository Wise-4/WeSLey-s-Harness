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
import { agent, methods, ndJsonStream, RequestError } from "@agentclientprotocol/sdk/unstable";
import { isRoomActivity, parseWorkIntent, type RoleProfile, type RoomProposal, type WorkerFeedback } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { prepareWorkContext } from "../../packages/server/src/runtime/work-context.js";
import { registerAssignments } from "../../packages/server/src/runtime/work-plan.js";
import { Store, type RoomEvent, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { allRoomEvents } from "./fixtures/room-events.js";

interface Scene { worker: string; reviewer: string }
type Room = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[]; liveTurns: Array<{ roleId: string }>; queue: unknown[] };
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
    return await response.json() as {
      result?: { tools?: { name: string }[]; isError?: boolean; content?: Array<{ type?: string; text?: string }> };
      error?: unknown;
    };
  }
  async function call(name: string, args: unknown, succeeds = true) {
    const response = await rpc("tools/call", { name, arguments: args });
    const result = response.result;
    assert.equal(!!result && !result.isError && !response.error, succeeds, JSON.stringify(response));
    return result;
  }
  const open = (directory: string, servers: readonly { name: string }[]) => {
    cwd = directory;
    const server = servers[0];
    assert(server && "url" in server);
    assert.equal(typeof server.url, "string");
    url = server.url as string;
    return { currentModeId: mode, availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] };
  };
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true }, loadSession: true },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    sessionId = randomUUID();
    return { sessionId, modes: open(params.cwd, params.mcpServers) };
  }).onRequest(methods.agent.session.load, ({ params }) => {
    sessionId = params.sessionId;
    return { modes: open(params.cwd, params.mcpServers) };
  }).onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const scene = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
      const tools = (await rpc("tools/list", {})).result!.tools!.map(tool => tool.name);
      const prompt = params.prompt.map(block => block.type === "text" ? block.text : "").join("\n");
      let answer = "Completed " + handle;
      if (handle === "astra" && tools.includes("propose_work") && !tools.includes("begin_engineering") &&
          prompt.trimEnd().endsWith("FOLLOW_AFTER_REMOVAL")) {
        answer = "The previous delivery is still available.";
      } else if (handle === "astra" && tools.includes("propose_work") && !tools.includes("begin_engineering") &&
          prompt.trimEnd().endsWith("LEGACY_INTAKE")) {
        await readFile(join(cwd, "main.txt"), "utf8");
        await client.notify(methods.client.session.update, {
          sessionId, update: { sessionUpdate: "tool_call", toolCallId: "intake-read", kind: "read", title: "Read initial file", status: "completed" },
        });
        return { stopReason: "cancelled" };
      } else if (prompt.endsWith("INVESTIGATE_MARKER") && handle === "astra") {
        assert.equal(mode, "readonly");
        assert(tools.includes("explore"));
        await call("explore", { tasks: [
          { roleId: scene.worker, task: "read-only inquiry" },
          { roleId: scene.worker, task: "inquiry lacking provider login" },
        ] });
      } else if (prompt.endsWith("inquiry lacking provider login") && handle === "worker") {
        throw RequestError.authRequired();
      } else if (prompt.endsWith("read-only inquiry") && handle === "worker") {
        assert.equal(mode, "readonly");
        assert.notEqual(cwd, join(root, "repo"));
        const { outcome } = await client.request(methods.client.session.requestPermission, { sessionId,
          toolCall: { toolCallId: "edit-inquiry", kind: "edit", title: "Edit main.txt", locations: [{ path: join(cwd, "main.txt") }] },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
        });
        assert.deepEqual(outcome, { outcome: "selected", optionId: "deny" });
        assert.equal(await readFile(join(cwd, "main.txt"), "utf8"), "local edit to preserve");
        answer = "Isolated inquiry result";
      } else if (handle === "astra" && prompt.includes("Complete the operator's original request using these investigation results.")) {
        assert(prompt.includes("Isolated inquiry result"));
        answer = "Research finished";
      } else if (handle === "astra" && prompt.endsWith("PLAN_ANCHOR")) {
        assert(tools.includes("propose_work") && !tools.includes("assign_workers"));
        await call("propose_work", { summary: "Build three dependency outputs", worktree: "feat/existing" });
        await appendFile(join(root, "dialogue-trace"), "opening " + sessionId + "\n");
        answer = "A and B are independent; C uses both. Use feat/existing.";
      } else if (handle === "astra" && prompt.endsWith("DIALOGUE_FOLLOWUP")) {
        assert(!prompt.includes("PLAN_ANCHOR"));
        await appendFile(join(root, "dialogue-trace"), "continued " + sessionId + "\n");
        answer = "I still have the plan";
      } else if (handle === "astra" && prompt.trimEnd().endsWith("LEGACY_PLAN_COMPAT")) {
        answer = "LEGACY_DIAGNOSIS: use feature-checkout for the repo and run the existing regression.";
      } else if (handle === "astra" && prompt.trimEnd().endsWith("LEGACY_PLAN_BUTTON")) {
        await call("propose_work", { summary: "Use feature-checkout for the existing regression", worktree: "feat/existing" });
        answer = "LEGACY_DIAGNOSIS: use feature-checkout for the repo and run the existing regression.";
      } else if (handle === "astra" && prompt.trimEnd().endsWith("LEGACY_PLAN_AMBIGUOUS")) {
        answer = "LEGACY_DIAGNOSIS: both feature-checkout and alternative-checkout are plausible.";
      } else if (handle === "neon" && prompt.trimEnd().endsWith("MID_RUN_STATUS")) {
        assert(prompt.includes('"key":"a"') && prompt.includes('"key":"b"'));
        answer = "A and B are running; C is waiting.";
      } else if (tools.includes("propose_work") && !tools.includes("begin_engineering") && handle === "astra") {
        assert(!tools.includes("assign_workers"));
        answer = "This is a dialogue, with no new work.";
      } else if (tools.includes("begin_engineering")) {
        assert.equal(handle, "astra");
        assert.equal(mode, "edit");
        const target = join(root, "feature-checkout");
        assert.notEqual(cwd, target);
        assert.notEqual(cwd, join(root, "repo"));
        const head = async (cwd: string) => (await run("git", ["rev-parse", "HEAD"], { cwd, windowsHide: true })).stdout.trim();
        assert.equal(await head(cwd), await head(target));
        if (prompt.includes("LEGACY_DIAGNOSIS:")) return { stopReason: "cancelled" };
        assert(prompt.includes("Build three dependency outputs"));
        await call("begin_engineering", { acceptance: ["a and b are independently verified; c consumes both exactly once"], reviewerRoleId: scene.reviewer });
      } else if (tools.includes("assign_workers")) {
        assert.equal(handle, "astra");
        assert.equal(mode, "edit");
        const prior = await lines(join(root, "astra-implementation"));
        await appendFile(join(root, "astra-implementation"), "turn\n");
        if (!prior.length) {
          assert.throws(() => registerAssignments([], "astra-node", [{ ...assignment(scene.worker, "a"), writeScope: ["../outside"] }]),
            /writeScope must contain relative paths/u);
          const assigned = await call("assign_workers", { tasks: ["a", "b", "c"].map(key => assignment(scene.worker, key)) });
          const assignedText = assigned?.content?.[0]?.text;
          assert(assignedText, JSON.stringify(assigned));
          const assignedItems = (JSON.parse(assignedText) as { items: Array<{ planItemKey: string; nodeId: string }> }).items;
          assert.deepEqual(assignedItems.map(item => item.planItemKey), ["a", "b", "c"]);
          await writeFile(join(root, "assigned-b"), assignedItems.find(item => item.planItemKey === "b")!.nodeId);
        } else if (prior.length === 1) {
          const rejected = await call("assign_workers", {
            tasks: [{ ...assignment(scene.worker, "b"), task: "A different task for the same key" }],
          }, false);
          assert.equal(rejected?.isError, true);
          assert.match(rejected?.content?.map(part => part.text ?? "").join("\n") ?? "", /different parameters/u);
          const replayed = await call("assign_workers", { tasks: [assignment(scene.worker, "b")] });
          const replayedText = replayed?.content?.[0]?.text;
          assert(replayedText, JSON.stringify(replayed));
          const replayedItems = (JSON.parse(replayedText) as { items: Array<{ planItemKey: string; nodeId: string }> }).items;
          assert.equal(replayedItems.length, 1);
          assert.equal(replayedItems[0]!.planItemKey, "b");
          assert.equal(replayedItems[0]!.nodeId, await readFile(join(root, "assigned-b"), "utf8"));
        } else {
          assert.equal(prior.length, 2, "Expected the original report on the third implementation turn");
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
      } else assert.fail("Unexpected fixture turn for " + handle);
      await client.notify(methods.client.session.update, {
        sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
      });
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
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
    const ws = await api<{ id: string; defaultBranch: string }>("/workspaces", 201, "POST", { name: "V9 plans", repoRoot: repo });
    assert.equal(ws.defaultBranch, "main");
    const roles: Record<string, string> = {};
    for (const handle of ["neon", "astra", "worker", "reviewer"]) {
      const role = await api<RoleProfile>("/roles", 201, "POST", { handle, displayName: handle, rolePrompt: "",
        acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", handle, root] });
      roles[handle] = role.id;
    }
    await writeFile(join(root, "scene.json"), JSON.stringify({ worker: roles.worker!, reviewer: roles.reviewer! } satisfies Scene));
    const room = await api<Room>("/workspaces/" + ws.id + "/rooms", 201, "POST", { title: "A and B before C" });
    const path = "/rooms/" + room.id, view = () => api<Room>(path, 200);
    await api(path, 200, "PATCH", { team: { ...room.taskState.team, neonRoleId: roles.neon, maxConcurrency: 2 } });
    const settled = (message: string) => until(async () => {
      const current = await view();
      return !current.hasActiveJob ? current : undefined;
    }, message);
    await api(path + "/messages", 202, "POST", { text: "LEGACY_INTAKE" });
    const intake = await settled("Astra direct intake did not settle");
    assert.equal(intake.status, "idle");
    assert.equal(intake.taskState.inboxGroup, "idle");
    assert.equal(intake.taskState.organization, undefined);
    assert.equal(intake.taskState.team?.neonRoleId, roles.neon);
    assert.equal(intake.taskState.conversation?.roleId, roles.astra);
    const inquiry = await api<RoomEvent>(path + "/messages", 202, "POST", { text: "@astra 只读调查 INVESTIGATE_MARKER" });
    const replies = (await settled("Inquiry did not settle")).events.filter(event => event.id > inquiry.id && event.kind === "agent_message");
    assert.deepEqual(replies.filter(isRoomActivity).map(event => event.contentText), ["Research finished"]);
    assert(replies.some(event => event.contentText === "Isolated inquiry result"));
    const feedback = await api<WorkerFeedback>("/workspaces/" + ws.id + "/worker-feedback/" + roles.worker, 200);
    assert.equal(feedback.combinations?.[0]?.execution?.taskKind, "investigation");
    assert.equal(feedback.attempts.length, 2);
    assert.deepEqual(feedback.combinations[0].failureCauses, { auth_required: 1 });
    assert.equal(feedback.attempts.find(attempt => attempt.outcome === "failed")?.failure, "auth_required");
    assert.equal((feedback.attempts[0] as { taskSourceEventId?: number }).taskSourceEventId, inquiry.id);
    await api(path + "/messages", 202, "POST", { text: "@astra PLAN_ANCHOR" });
    const planned = await settled("Astra did not propose work");
    const proposal = planned.events.find(event => event.kind === "work_proposed")!;
    assert(proposal && planned.taskState.organization === undefined);
    assert.equal(planned.taskState.conversation?.roleId, roles.astra);
    const plan = (await api<{ proposal: RoomProposal }>(path + "/proposal", 200)).proposal;
    assert.equal(plan.eventId, proposal.id);
    assert.equal(plan.suggestedBranch, "feat/existing");
    assert.equal(plan.branches.find(item => item.branch === plan.suggestedBranch)?.head, targetHead);
    const approve = { eventId: plan.eventId, branch: "feat/existing", head: targetHead };
    const approveInput = { text: "执行本地方案", mode: "work", requestId: "button", proposal: approve };
    await api(path + "/messages", 409, "POST", { ...approveInput, proposal: { ...approve, head: mainHead } });
    await api(path + "/messages", 409, "POST", { ...approveInput, proposal: { ...approve, eventId: plan.eventId + 100 } });
    assert.equal((await view()).events.length, planned.events.length);
    await daemon.close(); daemon = await startDaemon(data, 0);
    await api(path + "/messages", 202, "POST", { text: "@astra DIALOGUE_FOLLOWUP" });
    await settled("Cold dialogue did not resume");
    const [first, second] = await lines(join(root, "dialogue-trace"));
    assert.equal(first!.split(" ")[1], second!.split(" ")[1]);
    await api(path + "/messages", 202, "POST", { text: "@astra 如果按这个方案继续？" });
    const questioned = await settled("Question did not settle");
    assert.equal(questioned.taskState.organization, undefined);
    assert.equal((await api<{ proposal: RoomProposal }>(path + "/proposal", 200)).proposal.eventId, plan.eventId);
    const approval = { text: "@astra 按照这个思路选择合适的subagent去完成推进", requestId: "approve-plan" };
    const approved = await api<RoomEvent>(path + "/messages", 202, "POST", approval);
    assert.equal((await api<RoomEvent>(path + "/messages", 202, "POST", approval)).id, approved.id);
    await until(async () => (await lines(join(root, "workers-started"))).length >= 2 ? true : undefined, "A and B never overlapped");
    let active = await view();
    assert.equal(active.taskState.organization!.conversationPlanEventId, proposal.id);
    assert.equal(active.taskState.taskSourceEventId, approved.id);
    await api(path + "/messages", 409, "POST", approveInput);
    assert.deepEqual(await api(path + "/proposal", 200), {});
    const nodes = () => active.taskState.organization!.nodes.filter(n => n.planItemKey);
    assert.equal(nodes().length, 3);
    assert.equal(nodes().find(n => n.planItemKey === "c")!.workerStage, "queued");
    assert.equal(nodes().find(n => n.planItemKey === "b")!.id, await readFile(join(root, "assigned-b"), "utf8"));
    assert.deepEqual((await lines(join(root, "workers-started"))).sort(), ["a", "b"]);

    await api(path + "/messages", 202, "POST", { text: "@neon MID_RUN_STATUS" });
    await until(async () => (await view()).events.some(event => event.contentText === "A and B are running; C is waiting.") ? true : undefined,
      "Neon could not describe the running task");

    const beforeNeonWork = await view();
    const nodesBeforeNeonWork = beforeNeonWork.taskState.organization!.nodes.map(node => node.id);
    for (const [text, requestId] of [
      ["@neon RESUBMIT_SAME", "neon-resubmit-same"],
      ["@neon RESUBMIT_CHANGED", "neon-resubmit-changed"],
    ] as const) {
      await api(path + "/messages", 400, "POST", { text, mode: "work", requestId });
      const afterReject = await view();
      assert.equal(afterReject.queue.length, 0);
      assert.deepEqual(afterReject.taskState.organization!.nodes.map(node => node.id), nodesBeforeNeonWork);
    }

    const currentBatch = active.taskState.organization!.workerBatch!.id;
    const astraNode = active.taskState.organization!.nodes.find(node => node.tier === "astra")!;
    assert.equal(astraNode.roleId, roles.astra);
    assert.deepEqual(registerAssignments(active.taskState.organization!.nodes, astraNode.id, [assignment(roles.worker!, "b")]), []);
    assert.throws(() => registerAssignments(active.taskState.organization!.nodes, astraNode.id, [
      { ...assignment(roles.worker!, "b"), task: "A different task for the same key" },
    ]), /different parameters/u);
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
    await api("/roles/" + roles.reviewer, 409, "DELETE");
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
    await api(path + "/messages", 202, "POST", { text: "@astra 继续" });
    assert.equal((await view()).status, "coding", "Resumed workers must be visible as active implementation");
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
    assert.equal((await lines(join(root, "astra-implementation"))).length, 3);
    assert.deepEqual(finalC.inputs, boundInputs);
    assert.deepEqual(JSON.parse(await readFile(join(root, "observed-c-inputs.json"), "utf8")), boundInputs);
    assert(done.taskState.finalCommitSha);
    assert.equal(done.taskState.baseCommitSha, targetHead);
    type Milestones = { milestones: import("../../packages/shared/src/index.js").WorkMilestone[]; throughId: number };
    const timeline = await api<Milestones>(path + "/milestones?taskId=" + source, 200);
    assert(timeline.milestones.every(m => m.taskSourceEventId === source && m.summary.length <= 160));
    assert.equal(timeline.milestones.filter(m => m.stage === "merged").length, 3);
    assert(timeline.milestones.some(m => m.kind === "test_result" && m.exitCode === 0));
    assert(timeline.milestones.some(m => m.kind === "work_audit" && m.verdict === "pass"));
    assert(timeline.milestones.some(m => m.kind === "technical_result" && m.tree === done.taskState.lastAuditedTreeSha));
    const last = await api<Milestones>(path + "/milestones?taskId=" + source + "&afterId=" + timeline.throughId, 200);
    assert.deepEqual(last.milestones, []);
    await api(path + "/milestones?taskId=-1", 400);
    const delivery = await api<{ defaultBranch: string; defaultHead: string; taskHead: string; mode: string }>(path + "/delivery/preflight", 200);
    assert.equal(delivery.defaultBranch, "feat/existing");
    assert.equal(delivery.defaultHead, targetHead);
    assert.equal(delivery.mode, "fast_forward");
    assert.equal((await targetGit("rev-parse", "HEAD")).stdout.trim(), targetHead);
    assert.equal((await targetGit("status", "--porcelain")).stdout, "");
    assert.equal((await git("rev-parse", "HEAD")).stdout.trim(), mainHead);
    assert.equal(await readFile(join(repo, "main.txt"), "utf8"), "local edit to preserve");
    await api(path + "/messages", 202, "POST", { text: "@astra 按这个方案继续" });
    assert.equal((await settled("Completed-plan answer did not settle")).taskState.taskSourceEventId, source);
    const worktrees = "/workspaces/" + ws.id + "/worktrees";
    const checkout = (await api<{ id: string; path: string }[]>(worktrees, 200))
      .find(entry => entry.path === done.taskState.worktreePath)!;
    await api(worktrees + "/" + checkout.id, 200, "DELETE", { expectedHead: delivery.taskHead });
    await api(path + "/messages", 202, "POST", { text: "FOLLOW_AFTER_REMOVAL" });
    const afterRemoval = await settled("Follow-up after cleaning the checkout");
    assert.equal(afterRemoval.taskState.worktreePath, undefined);
    assert.equal(afterRemoval.taskState.deliveryTarget?.defaultBranch, "feat/existing");
    assert.deepEqual(await api(path + "/delivery/preflight", 200), delivery);
    const heads = { expectedDefaultHead: delivery.defaultHead, expectedTaskHead: delivery.taskHead };
    const originalCheck = await readFile(join(target, "check.mjs"), "utf8");
    await writeFile(join(target, "check.mjs"), originalCheck + "\n// local edit");
    await api(path + "/delivery/merge", 409, "POST", heads);
    assert.equal((await targetGit("rev-parse", "HEAD")).stdout.trim(), targetHead);
    assert.equal(await readFile(join(target, "check.mjs"), "utf8"), originalCheck + "\n// local edit");
    await writeFile(join(target, "check.mjs"), originalCheck);
    const merged = await api<{commitSha: string}>(path + "/delivery/merge", 200, "POST", heads);
    assert.equal(merged.commitSha, delivery.taskHead);
    assert.equal((await targetGit("rev-parse", "HEAD")).stdout.trim(), delivery.taskHead);
    assert.equal((await targetGit("status", "--porcelain")).stdout, "");
    assert.equal(await readFile(join(target, "c.txt"), "utf8"), "ab");
    assert.equal((await git("rev-parse", "HEAD")).stdout.trim(), mainHead);
    assert.equal(await readFile(join(repo, "main.txt"), "utf8"), "local edit to preserve");
    const store = new Store(join(data, "data.sqlite"));
    const bindings = store.roomEvents.workAssignments(room.id,store.roomEvents.roomEventCursor(room.id),[source!]);
    const cBinding = bindings.find(e => (e.payload as { planItemKey:string }).planItemKey === "c");
    assert.equal(cBinding?.kind,"work_inputs_bound");
    assert.deepEqual((cBinding!.payload as {inputs:unknown[]}).inputs,boundInputs);
    assert.equal(store.roomEvents.workAssignments(room.id,source!,[source!]).length,0);
    const childResults = allRoomEvents(store, room.id).filter(e => e.kind === "test_result" && (e.payload as { nodeId?: string }).nodeId === b.id);
    const archivedPlan = store.rooms.getRoom(room.id)!;
    const nextRequest = store.roomEvents.appendEvent(archivedPlan,{kind:"human_message",actorType:"human",actorId:"operator",contentText:"Explain C's inputs from the previous job"});
    const subsequent: RoomRecord = {...archivedPlan,taskState:{...archivedPlan.taskState,taskSourceEventId:nextRequest.id,
      organization:{flowVersion:9,request:nextRequest.contentText!,phase:"astra",nodes:[],revisionCount:0,sourceEventIds:[source!]} }};
    store.rooms.updateRoom(subsequent);
    const later = prepareWorkContext(store,store.rooms.getRoom(room.id)!,{requestEventId:nextRequest.id,throughEventId:nextRequest.id});
    assert(later.delivery.eventIds.includes(cBinding!.id) && boundInputs.every(input=>later.prompt.includes(input.commit)));
    const selection = await api<Room>("/workspaces/" + ws.id + "/rooms", 201, "POST", { title: "Target selection" });
    const selectionPath = "/rooms/" + selection.id;
    for (const [summary, expected] of [
      ["目标分支：feat/missing", undefined],
      ["目标分支：feat/existing/sub", undefined],
      ["不要改 feat/existing", undefined],
      ["feat/existing，不能修改", undefined],
      ["只修改 main，保留 feat/existing 分支不动", undefined],
      ["在 main 和 feat/existing 之间选择", undefined],
      ["目标分支：feat/missing，参考 feat/existing", undefined],
      ["核对 " + join(target, "check.mjs"), undefined],
      ["再次核实当前配置", "main"],
      ["目标分支：`feat/existing`", "feat/existing"],
      ["待核实 feat/old、fix/unrelated 是否已合入。\n已定位到 `feat/existing` 工作树。\n" +
        join(target, "check.mjs") + "\n" + join(repo, "main.txt"), "feat/existing"],
    ] as const) {
      store.roomEvents.appendEvent(selection, { kind: "work_proposed", actorType: "agent", actorId: roles.astra!,
        contentText: summary, payload: { scope: "dialogue" } });
      const { proposal } = await api<{ proposal: RoomProposal }>(selectionPath + "/proposal", 200);
      assert.equal(proposal.suggestedBranch, expected, summary);
      if (!expected) {
        assert(proposal.targetIssue && proposal.branches.length >= 2);
        await api(selectionPath + "/messages", 409, "POST", { text: "@astra go" });
      }
    }
    store.close();
    assert(childResults.some(e => (e.payload as { code?: number }).code !== 0));
    assert(childResults.some(e => (e.payload as { code?: number }).code === 0));

    await git("worktree", "add", "-b", "feat/alternative", join(root, "alternative-checkout"));
    await git("worktree", "add", "-b", "feat/same-project-name", join(root, "unrelated-checkout", "repo"));
    for (const variant of ["COMPAT", "AMBIGUOUS", "BUTTON"]) {
      const legacy = await api<Room>("/workspaces/" + ws.id + "/rooms", 201, "POST", { title: "Legacy " + variant });
      const legacyPath = "/rooms/" + legacy.id;
      const settledLegacy = () => until(async () => {
        const current = await api<Room>(legacyPath, 200);
        return current.hasActiveJob ? undefined : current;
      }, "Legacy dialogue did not settle");
      if (variant === "COMPAT") {
        await api(legacyPath, 200, "PATCH", { team: { ...legacy.taskState.team, neonRoleId: roles.neon } });
        await api(legacyPath + "/messages", 202, "POST", { text: "LEGACY_INTAKE" });
        const intake = await settledLegacy();
        assert.equal(intake.status, "idle");
        assert.equal(intake.taskState.inboxGroup, "idle");
        assert.equal(intake.taskState.organization, undefined);
        assert.equal(intake.taskState.team?.neonRoleId, roles.neon);
        assert.equal(intake.taskState.conversation?.roleId, roles.astra);
      }
      await api(legacyPath + "/messages", 202, "POST", { text: "@astra 简短告诉我后续应该怎么做？ LEGACY_PLAN_" + variant });
      const beforeApproval = await settledLegacy();
      if (variant === "BUTTON") {
        const pending = (await api<{proposal: RoomProposal}>(legacyPath + "/proposal", 200)).proposal;
        assert(pending.eventId > 0);
        assert.equal(pending.suggestedBranch, "feat/existing");
        assert.equal(pending.branches.find(item => item.branch === pending.suggestedBranch)?.head, delivery.taskHead);
      } else assert(!beforeApproval.events.some(event => event.kind === "work_proposed"));
      const approvalText = "@astra 好，直接按上轮方案推进吧";
      if (variant === "AMBIGUOUS") {
        const rejected = await api<{ error: string }>(legacyPath + "/messages", 409, "POST", { text: approvalText });
        assert.match(rejected.error, /多个工作树/u);
        assert.equal((await settledLegacy()).taskState.organization, undefined);
      }
      if (variant === "BUTTON") {
        const snapshot = (await api<{proposal: RoomProposal}>(legacyPath + "/proposal", 200)).proposal;
        const choose = { ...approveInput, proposal: { ...approve, eventId: snapshot.eventId, head: delivery.taskHead } };
        const before = await targetGit("rev-parse", "HEAD");
        assert.equal(before.stdout.trim(), delivery.taskHead);
        await targetGit("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "New target baseline");
        await api(legacyPath + "/messages", 409, "POST", choose);
        choose.proposal.head = (await targetGit("rev-parse", "HEAD")).stdout.trim();
        const first = await api<RoomEvent>(legacyPath + "/messages", 202, "POST", choose);
        assert.equal((await api<RoomEvent>(legacyPath + "/messages", 202, "POST", choose)).id, first.id);
      } else {
        const text = variant === "AMBIGUOUS" ? approvalText + "，目标工作树：feat/existing" : "按照路线持续推进吧";
        assert.equal(parseWorkIntent(text, { roleHandle: "astra" }).kind, "authorize");
        await api(legacyPath + "/messages", 202, "POST", { text });
      }
      const resumed = await settledLegacy();
      assert.equal(resumed.taskState.organization?.target?.defaultBranch, "feat/existing");
      assert.equal(resumed.taskState.organization?.phase, "astra");
      assert.equal(resumed.status, "paused");
      assert.match(resumed.taskState.pauseReason!, /adapter cancelled/iu);
    }
    console.log("PASS V9 direct Astra proposals, cold ACP reuse, linked targets and ambiguity, explicit Neon status, request replay, and work recovery with A once, B twice, C once");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
