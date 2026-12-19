import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, type SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store } from "../../packages/server/src/storage/store.js";
import type { MemoryProfile, RoleProfile, RoomEvent, RoomRecord, TaskLesson, TaskMemory, WorkContextSource, WorkerFeedback } from "../../packages/shared/src/index.js";

const quote = "以后答复请先给结论。";
const rule = "LEAD_ONLY_872";
const accepted = "改动已通过回归与独立审查，未测性能。";
const changeLesson = {
  cause: "output.txt 的初始值是 before，校验脚本要求 ready。",
  attempts: ["初始内容运行 verify.mjs，退出码为 1。", "隔离修改后，子任务和整体验证均通过。"],
  reuse: "用相同的校验脚本检查候选树，再独立复核文件内容。",
  invalidWhen: ["输出格式变化时重新核对期望值。", "校验脚本变化时必须重新验证。"],
  next: "另做性能基准测试。",
} satisfies TaskLesson;
const diagnosisLesson = {
  cause: "两次历史执行都属于另一型号，本次组合没有样本。",
  attempts: ["按本次型号检查角色的历史成绩。"],
  reuse: "先核对执行型号和排除的样本数。",
  invalidWhen: ["本组合有新样本时重新统计。"],
  next: "等待本型号的独立执行样本。",
} satisfies TaskLesson;
const pocRequest = "检查已验收的 output.txt 是否已经出现在默认分支";
const experiment = { expectation: "默认分支保留原值。", observation: "output.txt 仍为 before。", scope: "临时仓库的 main 分支。" };
const pocLesson = { reuse: "分别读取任务提交和默认分支的输出。", invalidWhen: ["合入默认分支后重新检查。"] } satisfies TaskLesson;
const original = "old-case-source-2197";
const handoff = "Use the local file and repeat the check";
type Room = RoomRecord & { hasActiveJob: boolean; hasProposal: boolean; conversationRoleId?: string; events: RoomEvent[] };
type Trace = { stage: string; pid: number; sessionId: string; cwd: string };

async function peer(root: string) {
  let cwd = "", url = "", model = "model-a";
  const configOptions = (): SessionConfigOption[] => [
    { type: "select", id: "model", name: "Model", currentValue: model,
      options: ["model-a", "model-b"].map(value => ({ value, name: value })) },
    { type: "select", id: "effort", name: "Effort", currentValue: "high", options: [{ value: "high", name: "High" }] },
  ];
  async function rpc(method: string, params: object) {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const reply = await response.json() as { result?: { tools?: { name: string }[]; isError?: boolean }; error?: unknown };
    assert(response.ok && !reply.error && reply.result, JSON.stringify(reply));
    return reply.result;
  }
  async function call(name: string, args: object, allowed = true) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert.equal(!result.isError, allowed, JSON.stringify({ name, result }));
    return JSON.stringify(result);
  }

  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    url = server.url;
    cwd = params.cwd;
    return { sessionId: randomUUID(), configOptions: configOptions(),
      modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }] } };
  }).onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    assert.equal(params.configId, "model");
    model = String(params.value);
    return { configOptions: configOptions() };
  }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const { sessionId } = params;
    const tools = (await rpc("tools/list", {})).tools!.map(tool => tool.name);
    const prompt = params.prompt.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    const lines = prompt.split("\n");
    const packet = JSON.parse(lines.find(line => line.startsWith('{"version":1,"roomId":'))!) as {
      requestEventId: number; sources: WorkContextSource[];
    };
    const source = packet.sources.find(item => item.kind === "human_message" && item.text.includes(quote));
    const preference = { target: "preference", action: "upsert", section: "Communication", key: "summary",
      reason: "Explicit operator preference", content: quote };
    const explicit = { kind: "explicit", sourceEventId: source?.eventId, quote };
    const test = { command: process.execPath, args: ["verify.mjs"] };
    let stage: string;

    if (tools.includes("begin_engineering") || tools.includes("assign_workers")) {
      const roster = JSON.parse(lines.find(line => line.startsWith("{") && line.includes('"workerSampleLimit":'))!);
      assert.equal(roster.roles.length, 1);
      const [card] = roster.roles;
      assert.equal(card.id, roster.astraRoleId);
      assert.equal(card.model, model);
      assert.equal(card.host, "custom");
      assert.equal(card.effort, model === "model-b" ? null : "high");
      assert.equal(card.speedTier, null);
      assert.equal(card.cost, "included");
      assert(card.eligibleForAssignment && card.profileVersion === 1 && !("performance" in card));
      if (model === "model-b") {
        stage = "different-model";
        assert.equal(card.excludedTurns, 2);
        assert.deepEqual(card.combinations, []);
        const evidenceEventIds = [packet.requestEventId];
        if (prompt.includes(pocRequest)) {
          stage = "poc";
          assert.equal(await readFile(join(cwd, "output.txt"), "utf8"), "before\n");
          await call("report", { kind: "poc", summary: experiment.observation, evidenceEventIds, experiment,
            limitations: ["仅检查默认分支。"], lesson: pocLesson });
        } else {
          const report = { kind: "diagnosis", summary: "No matching prior executions", evidenceEventIds, limitations: [] };
          await call("report", { ...report, lesson: { ...diagnosisLesson, evidenceEventIds: [1] } }, false);
          await call("report", { ...report, lesson: diagnosisLesson });
        }
      } else if (tools.includes("begin_engineering")) {
        stage = "begin";
        assert(source && prompt.includes("<preference>") && prompt.includes("output.txt"));
        await call("begin_engineering", { acceptance: ["output.txt contains ready"], reviewerRoleId: card.id });
      } else if ((await readFile(join(cwd, "output.txt"), "utf8")) === "before\n") {
        stage = "assign";
        await assert.rejects(promisify(execFile)(test.command, test.args, { cwd, windowsHide: true }), { code: 1 });
        await call("upsert_memory_entry", { ...preference, action: "remove", provenance: explicit }, false);
        await call("upsert_memory_entry", { ...preference, key: "task", provenance: explicit }, false);
        await call("assign_workers", { tasks: [{ roleId: card.id, task: "Write ready to output.txt. " + handoff, planItemKey: "output",
          writeScope: ["output.txt"], rationale: "One isolated writer owns this file", test }] });
      } else {
        stage = "verify";
        assert.equal(card.excludedTurns, 0);
        assert.equal(card.combinations.length, 1);
        const [implementation] = card.combinations;
        assert.equal(implementation.kind, "implementation");
        assert.equal(implementation.testedNodes, 1);
        assert.deepEqual(implementation.tests, { passed: 1, failed: 0, unknown: 0 });
        await call("report", { kind: "change", summary: "Integrated isolated output", test });
      }
    } else if (tools.includes("propose_work")) {
      stage = "dialogue";
      assert.equal(source?.eventId, packet.requestEventId);
      assert(tools.includes("search_history"));
      assert((await call("search_history",{query:"类似输出核验"})).includes("历史项目"));
      assert((await call("get_memory_source",{event_id:1})).includes(original));
      await call("upsert_memory_entry", preference, false);
      await call("upsert_memory_entry", { ...preference, content: "Different content", provenance: explicit }, false);
      await call("upsert_memory_entry", { ...preference, provenance: explicit });
      await call("upsert_memory_entry", { ...preference, action: "remove" }, false);
      await call("propose_work", { summary: "Update output.txt and verify the result", worktree: "main", sourceEventIds: [packet.requestEventId] });
    } else if (tools.includes("submit_audit")) {
      stage = "audit";
      assert(!tools.includes("accept_result") && prompt.includes("verified output"));
      assert.equal(await readFile(join(cwd, "output.txt"), "utf8"), "ready\n");
      assert(source);
      await call("upsert_memory_entry", { ...preference, key: "auditor", provenance: explicit }, false);
      await call("submit_audit", { verdict: "pass", summary: "Audited isolated candidate", findings: [], coverage: {
        functional: { status: "passed", detail: "The file reads ready" },
        quality: { status: "passed", detail: "Only output.txt changed" },
        performance: { status: "unverified", detail: "No benchmark" },
      } });
    } else if (tools.includes("accept_result")) {
      stage = "accept";
      assert(prompt.includes("Audited isolated candidate"));
      await call("accept_result", { summary: accepted, lesson: { ...changeLesson, commit: "forged" } }, false);
      await call("accept_result", { summary: accepted, lesson: changeLesson });
    } else {
      stage = "worker";
      assert(prompt.includes("Write ready to output.txt") && prompt.includes(handoff) && source);
      await call("upsert_memory_entry", { ...preference, key: "worker", provenance: explicit }, false);
      await writeFile(join(cwd, "output.txt"), "ready\n");
    }
    assert.equal(prompt.includes(rule), stage !== "audit" && stage !== "worker");
    if (stage === "audit" || stage === "worker") {
      assert(!tools.includes("search_history") && !prompt.includes(original));
      await call("get_memory_source",{event_id:1},false);
      await call("get_memory_source",{event_id:Number(await readFile(join(root,"restricted-id"),"utf8"))},false);
    }
    await appendFile(join(root, "turns"), JSON.stringify({ stage, cwd, pid: process.pid, sessionId } satisfies Trace) + "\n");
    await client.notify(methods.client.session.update, { sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: stage === "dialogue" ? original : stage } } });
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-single-lead-")));
  const repo = join(root, "repo"), data = join(root, "data");
  const git = async (...args: string[]) => (await promisify(execFile)("git", args, { cwd: repo, windowsHide: true })).stdout.trim();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  async function api<T>(path: string, body?: object, status = 200, method = body ? "POST" : "GET") {
    const response = await fetch(daemon!.url + "/api/" + path, { method, headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) });
    const text = await response.text();
    assert.equal(response.status, status, path + " " + text);
    return JSON.parse(text) as T;
  }
  async function settle(id: string, status = "idle") {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const room = await api<Room>("rooms/" + id + "?includeDiff=false");
      if (!room.hasActiveJob) {
        assert.equal(room.status, status, room.taskState.pauseReason ?? JSON.stringify(room.events.at(-1)));
        return room;
      }
      assert(Date.now() < deadline, "Single-lead task did not settle");
      await delay(40);
    }
  }

  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "Fixture");
    await git("config", "user.email", "fixture@example.invalid");
    await git("config", "core.autocrlf", "false");
    await writeFile(join(repo, "output.txt"), "before\n");
    await writeFile(join(repo, "verify.mjs"), [
      'import { readFileSync } from "node:fs";',
      'if (readFileSync("output.txt", "utf8") !== "ready\\n") process.exit(1);',
      'console.log("verified output");',
    ].join("\n"));
    await git("add", "--all");
    await git("-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    const initial = await git("rev-parse", "HEAD");
    const seed = new Store(join(data,"data.sqlite"));
    seed.workspaces.putWorkspace({id:"other",name:"历史项目",repoRoot:join(root,"prior"),defaultBranch:"main",createdAt:1});
    seed.rooms.createRoom({id:"prior",workspaceId:"other",title:"旧案",status:"idle",createdAt:1,updatedAt:1,
      taskState:{roomId:"prior",mandateEpoch:0,inboxGroup:"idle"}});
    const foreign = seed.roomEvents.appendEvent(seed.rooms.getRoom("prior")!,{kind:"human_message",actorId:"operator",actorType:"human",
      contentText:"类似输出核验 " + original});
    assert.equal(foreign.id,1);
    seed.close();
    daemon = await startDaemon(data, 0);
    const ws = await api<{ id: string }>("workspaces", { name: "Solo", repoRoot: repo }, 201);
    const role = await api<RoleProfile>("roles", { handle: "astra", displayName: "Astra", rolePrompt: "", model: "model-a",
      effort: "high", routing: { cost: "included" }, acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--peer", root] }, 201);
    await api("instructions", { expectedRevision: 0, text: rule, scope: "leads" }, 200, "PUT");
    const create = (title: string) => api<RoomRecord>("workspaces/" + ws.id + "/rooms", { title }, 201);
    const room = await create("Only Astra");
    const team = { astraRoleId: role.id, subagentRoleIds: [], maxConcurrency: 10 };
    assert.deepEqual(room.taskState.team, team);
    const path = "rooms/" + room.id;
    assert.equal((await api<Room>(path)).hasProposal,false);
    const source = await api<RoomEvent>(path + "/messages", { text: quote + "请记住这个偏好，并给出修改 output.txt 的方案。" }, 202);
    const discussion = await settle(room.id);
    assert.equal(discussion.hasProposal,true);
    const cited = discussion.events.find(e => e.kind === "agent_message" && e.contentText === original)!;
    assert((cited.payload as { externalHistory: boolean }).externalHistory);
    await writeFile(join(root,"restricted-id"),String(cited.id));
    assert.equal(discussion.conversationRoleId, role.id, JSON.stringify(discussion.events.at(-1)));
    assert.equal(discussion.taskState.organization, undefined);
    const proposal = discussion.events.find(event => event.kind === "work_proposed");
    assert(proposal && proposal.actorId === role.id, JSON.stringify(discussion.events.at(-1)));
    const profile = await api<MemoryProfile>("memory/profile?target=preference");
    assert.deepEqual(profile.evidence?.map(entry => entry.provenance), [{ kind: "explicit", sourceEventId: source.id, quote }]);

    // Crash after durable acceptance, with only the final human-facing receipt missing.
    const db = new DatabaseSync(join(data, "data.sqlite"));
    let go: RoomEvent;
    try {
      db.exec("CREATE TRIGGER stop_before_brief BEFORE INSERT ON events WHEN NEW.kind='briefing' BEGIN SELECT RAISE(ABORT, 'brief unavailable'); END;");
      go = await api<RoomEvent>(path + "/messages", { text: "go" }, 202);
      const pending = await settle(room.id, "paused");
      assert.equal(pending.taskState.organization?.engineering?.result?.kind, "change");
      assert.deepEqual(pending.taskState.organization?.engineering?.result?.lesson, changeLesson);
      assert(!pending.events.some(event => event.kind === "briefing"));
      db.exec("DROP TRIGGER stop_before_brief");
    } finally { db.close(); }
    await daemon.close();
    await git("switch", "-c", "different-target");
    daemon = await startDaemon(data, 0);
    await api(path + "/resume", { target: "organization" }, 202);
    const done = await settle(room.id);
    assert.equal(await git("branch", "--show-current"), "different-target");
    assert.equal(done.events.filter(e => e.kind === "commit_created").length, 1);
    assert.equal(done.events.filter(e => e.kind === "technical_result").length, 1);
    await git("switch", "main");
    const org = done.taskState.organization!;
    assert.equal(org?.phase, "done", JSON.stringify(done.events.at(-1)));
    assert.equal(org.conversationPlanEventId, proposal.id);
    assert.equal(org.engineering?.reviewerRoleId, role.id);
    assert.equal(org.engineering?.audit?.verdict, "pass");
    assert.equal(org.engineering?.result?.kind, "change");
    assert.deepEqual(org.nodes.map(node => node.tier), ["astra", "subagent", "subagent"]);
    assert(org.nodes.every(node => node.roleId === role.id && node.status === "completed"));
    assert.equal(done.events.filter(e => e.kind === "test_result").length, 2);
    const briefings = done.events.filter(e => e.kind === "briefing");
    assert.equal(briefings.length, 1);
    assert.equal(briefings[0]!.contentText, accepted);
    const resultEvent = done.events.find(event => event.kind === "technical_result")!;
    const commit = done.taskState.finalCommitSha!;
    const tree = await git("rev-parse", commit + "^{tree}");
    const delivered = org.engineering!.result!;
    const verification = done.events.filter(event => event.kind === "test_result").at(-1)!;
    const audit = done.events.find(event => event.kind === "work_audit")!;
    assert.deepEqual(delivered.lesson, changeLesson);
    assert.equal(delivered.commit, commit);
    assert.equal(delivered.snapshot?.worktreeTree, tree);
    assert.deepEqual(delivered.evidenceEventIds, [verification.id, audit.id]);
    const check = verification.payload as { code: number; tree: string; acceptanceRevision: number; taskSourceEventId: number };
    assert.equal(check.code, 0);
    assert.equal(check.tree, tree);
    assert.equal(check.acceptanceRevision, org.engineering!.acceptanceRevision);
    assert.equal(check.taskSourceEventId, go.id);
    assert.deepEqual(audit.payload, { ...org.engineering!.audit, taskSourceEventId: go.id });
    assert.deepEqual(org.engineering!.audit!.snapshot, delivered.snapshot);
    assert.deepEqual(resultEvent.payload, { ...delivered, taskSourceEventId: go.id, acceptanceRevision: org.engineering!.acceptanceRevision });
    assert.deepEqual(briefings[0]!.payload, { ...org.briefing, technical: true, authorRoleId: role.id, taskSourceEventId: go.id,
      technicalResultEventId: resultEvent.id, commit, tree, limitations: ["performance: No benchmark"],
      evidenceEventIds: org.engineering!.result!.evidenceEventIds });
    const saved = await api<MemoryProfile>("memory/profile?target=facts&workspaceId=" + ws.id);
    const receipt = saved.evidence?.find(entry => entry.key === "last-verified");
    assert.equal(receipt?.provenance.sourceEventId, done.events.find(event => event.kind === "commit_created")!.id);
    assert(receipt!.content.includes(commit.slice(0,12)) && receipt!.content.includes(tree.slice(0,12)));
    assert(!saved.markdown.includes(changeLesson.reuse), "Task lessons must not become workspace rules");
    assert.equal(await git("show", done.taskState.finalCommitSha + ":output.txt"), "ready");
    assert.equal(await git("rev-parse", "HEAD"), initial);
    assert.equal(await git("status", "--porcelain"), "");
    assert.deepEqual(await api<MemoryProfile>("memory/profile?target=preference"), profile);

    const traces: Trace[] = (await readFile(join(root, "turns"), "utf8")).trim().split("\n").map(row => JSON.parse(row));
    assert.deepEqual(traces.map(row => row.stage), ["dialogue", "begin", "assign", "worker", "verify", "audit", "accept"]);
    const isolated = traces.filter(t => ["worker", "verify", "audit", "accept"].includes(t.stage));
    for (const field of ["sessionId", "pid", "cwd"] as const) assert.equal(new Set(isolated.map(row => row[field])).size, 4, field);
    assert(isolated.every(row => row.cwd !== repo));
    const feedback = await api<WorkerFeedback>("workspaces/" + ws.id + "/worker-feedback/" + role.id);
    assert.equal(feedback.attempts.length, 2);

    const other = await create("Different model");
    await api("rooms/" + other.id + "/roles/" + role.id + "/override", { model: "model-b" });
    const diagnosis = await api<RoomEvent>("rooms/" + other.id + "/messages", { text: "检查当前模型可用的历史成绩", mode: "work" }, 202);
    const diagnosed = await settle(other.id);
    const result = diagnosed.taskState.organization?.engineering?.result;
    assert.equal(result?.kind, "diagnosis");
    assert.equal(result.summary, "No matching prior executions");
    assert.deepEqual(result.lesson, diagnosisLesson);
    assert.deepEqual(result.evidenceEventIds, [diagnosis.id]);
    const diagnosisEvent = diagnosed.events.find(event => event.kind === "technical_result")!;
    assert.deepEqual(diagnosisEvent.payload, { ...result, taskSourceEventId: diagnosis.id,
      acceptanceRevision: diagnosed.taskState.organization!.engineering!.acceptanceRevision });

    const probe = await create("Default branch POC");
    await api("rooms/" + probe.id + "/roles/" + role.id + "/override", { model: "model-b" });
    const request = await api<RoomEvent>("rooms/" + probe.id + "/messages", { text: pocRequest, mode: "work" }, 202);
    const observed = await settle(probe.id);
    const poc = observed.taskState.organization!.engineering!.result!;
    assert.equal(poc.kind, "poc");
    assert.deepEqual(poc.experiment, experiment);
    assert.deepEqual(poc.lesson, pocLesson);
    assert.deepEqual(poc.evidenceEventIds, [request.id]);
    const pocEvent = observed.events.find(event => event.kind === "technical_result")!;
    assert.deepEqual(pocEvent.payload, { ...poc, taskSourceEventId: request.id,
      acceptanceRevision: observed.taskState.organization!.engineering!.acceptanceRevision });

    const readCases = async (workspaceId: string) =>
      (await api<{ cases: TaskMemory[] }>("memory/cases?workspaceId=" + workspaceId)).cases;
    const beforeRestart = await readCases(ws.id);
    await daemon.close();
    daemon = await startDaemon(data, 0);
    const reopened = await api<Room>(path);
    assert.deepEqual(reopened.taskState.team, team);
    assert.equal(reopened.taskState.organization?.engineering?.result?.summary, accepted);
    assert.deepEqual(reopened.taskState.organization?.engineering?.result?.lesson, changeLesson);
    const cases = await readCases(ws.id);
    assert.deepEqual(cases, beforeRestart);
    assert.deepEqual(await readCases("other"), [], "Task lessons must stay in their project");
    assert.equal(cases.length, 3);
    function checkCase(task: RoomEvent, event: RoomEvent, status: TaskMemory["status"], lesson: TaskLesson) {
      const item = cases.find(entry => entry.taskEventId === task.id);
      assert(item, "Missing case for task #" + task.id);
      assert.equal(item.workspaceId, ws.id);
      assert.equal(item.roomId, task.roomId);
      assert.equal(item.sourceEventId, event.id, "Later briefing errors must not replace the accepted technical result");
      assert.equal(item.status, status);
      assert.equal(item.summary, event.contentText);
      assert.equal(item.cause, lesson.cause);
      assert.equal(item.reuse, lesson.reuse);
      assert.deepEqual(item.attempts, lesson.attempts ?? []);
      if (lesson.next) assert.equal(item.next, lesson.next);
      for (const limit of lesson.invalidWhen ?? []) assert(item.limitations.includes(limit));
      assert.equal(item.acceptanceRevision, (event.payload as { acceptanceRevision: number }).acceptanceRevision);
      assert(!JSON.stringify(item).includes(original));
      return item;
    }
    const verified = checkCase(go, resultEvent, "verified", changeLesson);
    assert.equal(verified.goal, proposal.contentText);
    assert.equal(verified.commit, commit);
    assert.equal(verified.tree, tree);
    assert(verified.limitations.includes("performance: No benchmark"));
    assert(verified.evidence.every(item => done.events.some(event => event.id === item.eventId && event.id < resultEvent.id)));
    for (const evidence of [proposal, verification, audit]) {
      assert(verified.evidence.some(item => item.eventId === evidence.id), "Missing " + evidence.kind);
    }
    const investigation = checkCase(diagnosis, diagnosisEvent, "diagnosis", diagnosisLesson);
    assert.equal(investigation.goal, diagnosis.contentText);
    const experimentCase = checkCase(request, pocEvent, "poc", pocLesson);
    assert.equal(experimentCase.goal, pocRequest);
    assert(experimentCase.limitations.includes(experiment.scope));
    assert(experimentCase.limitations.includes("仅检查默认分支。"));
    for (const item of [investigation, experimentCase]) {
      assert.equal(item.commit, undefined);
      assert.equal(item.tree, undefined);
    }
    console.log("PASS single Astra, explicit preference, go, same-role worker and independent audit, technical briefing, model-specific evidence, durable acceptance and task lessons");
  } finally {
    try { await daemon?.close(); } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

if (process.argv[2] === "--peer") await peer(process.argv[3]!);
else await verify();
