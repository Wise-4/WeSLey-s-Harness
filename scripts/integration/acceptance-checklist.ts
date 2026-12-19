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
import type { EngineeringAudit, RoomRecord, TeamConfig } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomEvent } from "../../packages/server/src/storage/store.js";
import { checklistAcceptanceError, validateAuditItems } from "../../packages/server/src/runtime/acceptance.js";
import { prepareWorkContext, publicWorkSource } from "../../packages/server/src/runtime/work-context.js";
import { roster } from "./fixtures/engineering.js";

const run = promisify(execFile);
const fixtureFlag = "--acceptance-fixture";
const localItems = [
  { item: "导出文件包含 id、name、status 三列", stage: "local" as const },
  { item: "导出校验命令退出码为 0", stage: "local" as const },
  { item: "预发布环境抽样核对", stage: "staging" as const },
  { item: "生产环境发布后核对", stage: "prod" as const },
];

interface FixtureLog {
  handle: string;
  kind: string;
  name?: string;
  ok?: boolean;
  verdict?: string;
  legacy?: boolean;
  rework?: boolean;
  message?: string;
}

async function fixturePeer(handle: "astra" | "reviewer", root: string) {
  let cwd = "";
  let sessionId = "";
  let endpoint = "";
  async function rpc(method: string, params: unknown) {
    const response = await fetch(endpoint, { method: "POST", signal: AbortSignal.timeout(15_000),
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    assert.equal(response.status, 200);
    return await response.json() as { result?: { tools?: { name: string; description?: string; inputSchema?: unknown }[];
      isError?: boolean; content?: { text?: string }[] }; error?: unknown };
  }
  async function call(name: string, args: unknown) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert(!result.error && result.result && !result.result.isError, JSON.stringify(result));
  }
  async function tryCall(name: string, args: unknown) {
    const result = await rpc("tools/call", { name, arguments: args });
    const text = result.result?.content?.map(item => item.text ?? "").join("") ?? JSON.stringify(result);
    return { ok: !result.error && !!result.result && !result.result.isError, text };
  }
  const log = (entry: FixtureLog) => appendFile(join(root, "acceptance-log.jsonl"), JSON.stringify(entry) + "\n");
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({ protocolVersion: params.protocolVersion,
      agentCapabilities: { mcpCapabilities: { http: true } } }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      const server = params.mcpServers[0];
      assert(server && "url" in server);
      endpoint = server.url;
      cwd = params.cwd;
      sessionId = randomUUID();
      return { sessionId, modes: { currentModeId: "edit",
        availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
    })
    .onRequest(methods.agent.session.setMode, () => ({}))
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
      const listedTools = (await rpc("tools/list", {})).result?.tools ?? [];
      const tools = listedTools.map(item => item.name);
      const auditTool = listedTools.find(item => item.name === "submit_audit");
      if (auditTool) {
        const description = auditTool.description ?? "";
        const schema = JSON.stringify(auditTool.inputSchema ?? {});
        assert(description.includes("test_result") && description.includes("evidenceEventIds"),
          "submit_audit description must explain independent test_result evidence: " + description);
        assert(schema.includes("evidenceEventIds") && /passed/i.test(schema),
          "submit_audit schema must describe evidenceEventIds for passed items: " + schema);
      }
      const send = (text: string) => client.notify(methods.client.session.update, { sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
      let text = "Done";
      if (tools.includes("begin_engineering")) {
        const reviewerRoleId = roster(prompt).neonRoleId!;
        const legacy = prompt.includes("LEGACY:");
        if (!legacy) {
          const rejected = await tryCall("begin_engineering", { acceptance: [
            { item: "预发布环境抽样核对", stage: "staging" },
            { item: "生产环境发布后核对", stage: "prod" },
          ], reviewerRoleId });
          await log({ handle, kind: "begin-attempt", name: "all-non-local", ok: rejected.ok, message: rejected.text.slice(0, 300) });
          assert(!rejected.ok, "an all-staging/prod checklist must be rejected before implementation");
          assert(rejected.text.includes("本地验收至少需要一项"),
            "all-non-local rejection must name the missing local item: " + rejected.text);
        }
        await call("begin_engineering", { acceptance: legacy
          ? ["导出文件包含 id、name、status 三列", "导出校验命令退出码为 0"] : localItems, reviewerRoleId });
        await log({ handle, kind: "begin", legacy });
        text = "已冻结验收清单";
      } else if (tools.includes("assign_workers")) {
        const check = 'import { readFileSync } from "node:fs";\nconst text = readFileSync("export.csv", "utf8");\nif (!text.trim()) process.exit(1);\nconsole.log("CSV header", text.split("\\n")[0]);\n';
        await writeFile(join(cwd, "check.mjs"), check);
        const rework = prompt.includes("Independent review requires changes");
        const legacy = prompt.includes("LEGACY:");
        await writeFile(join(cwd, "export.csv"), legacy || rework ? "id,name,status\n1,alpha,ok\n" : "id,name\n1,alpha\n");
        await call("report", { kind: "change", summary: rework ? "补上 status 列并重新验证" : "生成导出文件",
          test: { command: process.execPath, args: ["check.mjs"] } });
        await log({ handle, kind: "implement", legacy, rework });
        text = rework ? "已补上缺失的列" : "已生成导出文件";
      } else if (tools.includes("submit_audit")) {
        const checklistLine = prompt.split("\n").find(line => line.startsWith('{"acceptance":'));
        assert(checklistLine, "the reviewer prompt must include the frozen checklist");
        const { acceptance, verificationEventId } = JSON.parse(checklistLine) as {
          acceptance: Array<string | { item: string; stage: string }>; verificationEventId?: number };
        const legacy = acceptance.every(entry => typeof entry === "string");
        if (!legacy) assert(Number.isInteger(verificationEventId) && verificationEventId! > 0,
          "the reviewer prompt must include the real independent verification event ID");
        const header = (await readFile(join(cwd, "export.csv"), "utf8").catch(() => "")).split("\n")[0] ?? "";
        const hasStatus = header.split(",").includes("status");
        const coverage = {
          functional: { status: hasStatus ? "passed" as const : "unverified" as const, detail: hasStatus ? "已核对导出列" : "导出缺列" },
          quality: { status: "passed" as const, detail: "改动局部" },
          performance: { status: "unverified" as const, detail: "本地未压测" },
        };
        if (legacy) {
          assert(hasStatus, "legacy reviewer must inspect the artifact and see the status column before passing");
          await call("submit_audit", { verdict: "pass", summary: "旧客户端审查通过", findings: [], coverage: {
            functional: { status: "passed", detail: "旧路径回归" }, quality: { status: "passed", detail: "局部改动" },
            performance: { status: "unverified", detail: "未压测" } } });
          await log({ handle, kind: "audit", legacy: true, verdict: "pass" });
          text = "旧客户端审查完成";
        } else if (!hasStatus) {
          const evidence = [verificationEventId!];
          const attempt = async (name: string, payload: object) => {
            const result = await tryCall("submit_audit", payload);
            await log({ handle, kind: "audit-attempt", name, ok: result.ok, message: result.text.slice(0, 300) });
            assert(!result.ok, name + " must be rejected before recording an audit");
          };
          await attempt("missing-items", { verdict: "pass", summary: "缺少逐项结论", findings: [], coverage });
          await attempt("local-pending", { verdict: "pass", summary: "本地事项未通过", findings: [], coverage: {
            ...coverage, functional: { status: "passed", detail: "命令通过" } }, items: [
            { index: 0, status: "pending", observation: "尚未核对导出列" },
            { index: 1, status: "passed", observation: "check.mjs 退出码 0", evidenceEventIds: evidence },
            { index: 2, status: "pending", observation: "待预发布环境验证" },
            { index: 3, status: "pending", observation: "待生产环境验证" },
          ] });
          await attempt("staging-passed", { verdict: "pass", summary: "越权代验", findings: [], coverage, items: [
            { index: 0, status: "passed", observation: "export.csv 表头含 id,name,status", evidenceEventIds: evidence },
            { index: 1, status: "passed", observation: "check.mjs 退出码 0", evidenceEventIds: evidence },
            { index: 2, status: "passed", observation: "用本地证据放行预发布" },
            { index: 3, status: "pending", observation: "待生产环境验证" },
          ] });
          await attempt("bad-evidence", { verdict: "pass", summary: "引用不存在的证据", findings: [], coverage, items: [
            { index: 0, status: "passed", observation: "引用不存在的证据", evidenceEventIds: [999999] },
            { index: 1, status: "passed", observation: "check.mjs 退出码 0", evidenceEventIds: evidence },
            { index: 2, status: "pending", observation: "待预发布环境验证" },
            { index: 3, status: "pending", observation: "待生产环境验证" },
          ] });
          await attempt("no-evidence", { verdict: "pass", summary: "通过项缺少独立证据", findings: [], coverage, items: [
            { index: 0, status: "passed", observation: "未引用独立证据" },
            { index: 1, status: "passed", observation: "check.mjs 退出码 0", evidenceEventIds: evidence },
            { index: 2, status: "pending", observation: "待预发布环境验证" },
            { index: 3, status: "pending", observation: "待生产环境验证" },
          ] });
          await call("submit_audit", { verdict: "revise", summary: "导出缺少 status 列，退出码 0 不代表产物正确",
            findings: ["export.csv 表头只有 id,name"], coverage, items: [
              { index: 0, status: "failed", observation: "export.csv 表头只有 id,name，缺少 status 列" },
              { index: 1, status: "passed", observation: "check.mjs 退出码为 0，但只确认文件存在", evidenceEventIds: evidence },
              { index: 2, status: "pending", observation: "待预发布环境验证" },
              { index: 3, status: "pending", observation: "待生产环境验证" },
            ] });
          await log({ handle, kind: "audit", legacy: false, verdict: "revise" });
          text = "审查要求补齐导出列";
        } else {
          const evidence = [verificationEventId!];
          await call("submit_audit", { verdict: "pass", summary: "导出列完整，本地验收通过；预发布与生产待后续环境核对",
            findings: [], coverage, items: [
              { index: 0, status: "passed", observation: "export.csv 表头包含 id,name,status", evidenceEventIds: evidence },
              { index: 1, status: "passed", observation: "check.mjs 退出码为 0", evidenceEventIds: evidence },
              { index: 2, status: "shelved", observation: "预发布环境暂不适用" },
              { index: 3, status: "pending", observation: "待生产环境验证" },
            ] });
          await log({ handle, kind: "audit", legacy: false, verdict: "pass" });
          text = "本地验收通过";
        }
      } else if (tools.includes("accept_result")) {
        const recovering = prompt.includes("RECOVER-ACCEPT");
        const ready = !recovering || (await readFile(join(root, "recover-accept"), "utf8").catch(() => "")) === "ready";
        if (!ready) {
          text = "模拟验收中断";
        } else {
          await call("accept_result", { summary: "导出已包含全部列，本地验收通过；预发布与生产待后续环境核对。" });
          await log({ handle, kind: "accept" });
          text = "已验收";
        }
      }
      await send(text);
      return { stopReason: "end_turn" };
    })
    .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-acceptance-")));
  const repo = join(root, "repo");
  const data = join(root, "state");
  const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  type RoomView = RoomRecord & { hasActiveJob?: boolean };
  async function api<T>(path: string, options: { method?: string; body?: unknown; status?: number } = {}): Promise<T> {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const status = options.status ?? (options.body === undefined ? 200 : 201);
    const response = await fetch(daemon!.url + path, { method, signal: AbortSignal.timeout(10_000),
      ...(options.body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) }) });
    const output = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${output}`);
    return JSON.parse(output) as T;
  }
  async function complete(roomId: string) {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const room = await api<RoomView>(`/api/rooms/${roomId}?includeDiff=false`);
      if (room.status === "idle" && !room.hasActiveJob && room.taskState.finalCommitSha &&
          room.taskState.organization?.phase === "done") return room;
      assert(Date.now() < deadline && !["paused", "awaiting_approval", "needs_check"].includes(room.status),
        "room did not settle: " + JSON.stringify({ status: room.status, pauseReason: room.taskState.pauseReason,
          phase: room.taskState.organization?.phase, stage: room.taskState.organization?.engineering?.stage }));
      await delay(150);
    }
  }
  async function waitForRoom(roomId: string, ready: (room: RoomView) => boolean, label: string) {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const room = await api<RoomView>(`/api/rooms/${roomId}?includeDiff=false`);
      if (ready(room)) return room;
      assert(Date.now() < deadline, label + ": " + JSON.stringify({ status: room.status,
        pauseReason: room.taskState.pauseReason, phase: room.taskState.organization?.phase,
        stage: room.taskState.organization?.engineering?.stage }));
      await delay(150);
    }
  }
  async function allEvents(roomId: string): Promise<RoomEvent[]> {
    const collected: RoomEvent[] = [];
    let beforeId: number | undefined;
    for (;;) {
      const page = await api<{ events: RoomEvent[]; hasMoreEvents: boolean }>(
        `/api/rooms/${roomId}/events?limit=100` + (beforeId === undefined ? "" : `&beforeId=${beforeId}`));
      collected.unshift(...page.events);
      if (!page.hasMoreEvents || !page.events.length) break;
      beforeId = page.events[0]!.id;
    }
    return collected.sort((a, b) => a.id - b.id);
  }
  async function mutateRoom(roomId: string, mutate: (room: RoomRecord) => RoomRecord) {
    const store = new Store(join(data, "data.sqlite"));
    try {
      const room = store.rooms.getRoom(roomId);
      assert(room, "room must exist: " + roomId);
      store.rooms.updateRoom(mutate(room));
    } finally {
      store.close();
    }
  }
  try {
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main", "--template=");
    await git(repo, "config", "user.name", "Fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "README.md"), "acceptance fixture\n");
    await git(repo, "add", "--all");
    await git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
    daemon = await startDaemon(data, 0);
    const workspace = await api<{ id: string }>("/api/workspaces", { body: { name: "Acceptance", repoRoot: repo } });
    const writer = await api<{ id: string }>("/api/roles", { body: { handle: "astra", displayName: "Astra",
      rolePrompt: "Acceptance checklist fixture", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag, "astra", root] } });
    const reviewer = await api<{ id: string }>("/api/roles", { body: { handle: "neon", displayName: "Neon",
      rolePrompt: "Acceptance reviewer fixture", acpCommand: process.execPath,
      acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), fixtureFlag, "reviewer", root] } });
    const team: TeamConfig = { astraRoleId: writer.id, neonRoleId: reviewer.id, subagentRoleIds: [reviewer.id], maxConcurrency: 10 };
    const createRoom = async (title: string) => {
      const room = await api<{ id: string }>(`/api/workspaces/${workspace.id}/rooms`, { body: { title } });
      await api(`/api/rooms/${room.id}`, { method: "PATCH", body: { team }, status: 200 });
      return room.id;
    };

    const structuredId = await createRoom("导出验收");
    await api(`/api/rooms/${structuredId}/messages`, { body: { text: "修复导出：包含全部列", mode: "work" }, status: 202 });
    const structured = await complete(structuredId);
    const engine = structured.taskState.organization!.engineering!;
    assert.equal(engine.result?.kind, "change");
    assert(structured.taskState.finalCommitSha && structured.taskState.worktreePath);
    assert.equal((await readFile(join(structured.taskState.worktreePath, "export.csv"), "utf8")).split("\n")[0], "id,name,status");
    const events = await allEvents(structuredId);
    const audits = events.filter(event => event.kind === "work_audit");
    assert.equal(audits.length, 2, "one revise audit and one pass audit");
    const reviseAudit = audits[0]!;
    const passAudit = audits[1]!;
    type AuditPayload = EngineeringAudit & { taskSourceEventId?: number; environment?: string; itemsEvidenceVersion?: number };
    const revisePayload = reviseAudit.payload as AuditPayload;
    const passPayload = passAudit.payload as AuditPayload;
    assert.equal(engine.audit?.eventId, passAudit.id, "engine.audit must persist the pass audit event id");
    assert.equal(revisePayload.verdict, "revise");
    assert.equal(revisePayload.items?.length, 4);
    assert.equal(revisePayload.items![0]!.status, "failed");
    assert.match(revisePayload.items![0]!.observation, /缺少 status 列/);
    assert.equal(revisePayload.items![1]!.status, "passed");
    assert.equal(revisePayload.items![2]!.status, "pending");
    assert.equal(revisePayload.items![3]!.status, "pending");
    assert.equal(passPayload.verdict, "pass");
    assert.equal(passPayload.environment, "local");
    assert.equal(passPayload.items![0]!.status, "passed");
    assert.match(passPayload.items![0]!.observation, /id,name,status/);
    assert.equal(passPayload.items![1]!.status, "passed");
    assert.match(passPayload.items![1]!.observation, /check\.mjs 退出码为 0/);
    assert.equal(passPayload.items![2]!.status, "shelved");
    assert.equal(passPayload.items![3]!.status, "pending");
    const publicPassPayload = publicWorkSource(passAudit).payload as { environment?: string; items?: unknown[] };
    assert.equal(publicPassPayload.environment, "local");
    assert.equal(publicPassPayload.items?.length, 4);
    const tests = events.filter(event => event.kind === "test_result");
    assert.equal(tests.length, 2, "both command runs exited 0 even though the first artifact was incomplete");
    type TestPayload = { head?: string; indexTree?: string; code?: number; timedOut?: boolean; tree?: string; acceptanceRevision?: number; taskSourceEventId?: number };
    const taskSourceEventId = structured.taskState.taskSourceEventId;
    assert(taskSourceEventId !== undefined);
    for (const test of tests) {
      const payload = test.payload as TestPayload;
      assert.equal(payload.code, 0);
      assert.notEqual(payload.timedOut, true);
      assert.equal(payload.taskSourceEventId, taskSourceEventId);
      assert.equal(payload.acceptanceRevision, engine.acceptanceRevision);
    }
    const firstTest = tests[0]!;
    const passTest = tests[1]!;
    // 退出码相同。让证据链接可直接核对两版真实产物的差异。
    assert.match(firstTest.contentText ?? "", /^CSV header id,name$/mu);
    assert.match(passTest.contentText ?? "", /^CSV header id,name,status$/mu);
    assert.equal((firstTest.payload as TestPayload).tree, revisePayload.snapshot.worktreeTree);
    assert.equal((firstTest.payload as TestPayload).head, revisePayload.snapshot.head);
    assert.equal((firstTest.payload as TestPayload).indexTree, revisePayload.snapshot.indexTree);
    assert.equal((passTest.payload as TestPayload).tree, passPayload.snapshot.worktreeTree);
    assert.deepEqual(revisePayload.items![1]!.evidenceEventIds, [firstTest.id]);
    assert.deepEqual(passPayload.items![0]!.evidenceEventIds, [passTest.id]);
    assert.deepEqual(passPayload.items![1]!.evidenceEventIds, [passTest.id]);

    const acceptance = structured.mainlineView?.acceptance;
    assert(acceptance, "mainlineView must carry the checklist");
    assert.equal(acceptance.structured, true);
    assert.equal(acceptance.revision, engine.acceptanceRevision);
    assert.equal(acceptance.candidate, passPayload.snapshot.worktreeTree);
    assert.deepEqual(acceptance.rows.map(row => [row.stage, row.status]), [
      ["local", "passed"], ["local", "passed"], ["staging", "shelved"], ["prod", "pending"],
    ]);
    assert.deepEqual(acceptance.rows[0]!.evidenceEventIds, [passTest.id]);
    assert.deepEqual(acceptance.rows[1]!.evidenceEventIds, [passTest.id]);
    assert.equal(acceptance.rows[0]!.observationEventId, passAudit.id);
    assert.equal(acceptance.rows[1]!.observationEventId, passAudit.id);
    assert.equal(acceptance.rows[0]!.evidenceEventIds.includes(passAudit.id), false, "review cannot prove itself");
    assert.equal(events.find(event => event.id === acceptance.rows[0]!.evidenceEventIds[0])?.kind, "test_result");
    assert.equal(events.find(event => event.id === acceptance.rows[0]!.observationEventId)?.kind, "work_audit");
    assert.equal(events.find(event => event.id === acceptance.rows[1]!.evidenceEventIds[0])?.kind, "test_result");
    assert.equal(events.find(event => event.id === acceptance.rows[1]!.observationEventId)?.kind, "work_audit");
    assert.deepEqual(acceptance.rows[2]!.evidenceEventIds, []);
    assert.equal(acceptance.rows[2]!.observationEventId, undefined);
    assert.deepEqual(acceptance.rows[3]!.evidenceEventIds, []);
    assert.equal(acceptance.rows[3]!.observationEventId, undefined);
    assert.deepEqual(acceptance.stages.map(stage => [stage.stage, stage.passed, stage.shelved, stage.pending, stage.total]), [
      ["local", 2, 0, 0, 2], ["staging", 0, 1, 0, 1], ["prod", 0, 0, 1, 1],
    ]);
    assert.deepEqual(acceptance.summary, { total: 4, passed: 2, failed: 0, shelved: 1, pending: 1,
      localTotal: 2, localPassed: 2, blocked: false });

    const log = (await readFile(join(root, "acceptance-log.jsonl"), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as FixtureLog);
    const rejected = (name: string) => {
      const entry = log.find(item => item.name === name);
      assert(entry, "submit_audit must reject " + name);
      assert.equal(entry.ok, false, "submit_audit must reject " + name);
      return entry;
    };
    assert.match(rejected("missing-items").message ?? "", /逐项结论/);
    assert.match(rejected("local-pending").message ?? "", /本地必选事项未全部通过/);
    assert.match(rejected("staging-passed").message ?? "", /预发布事项不能/);
    assert.match(rejected("bad-evidence").message ?? "", /证据事件 #999999/);
    assert.match(rejected("bad-evidence").message ?? "", /test_result/);
    assert.match(rejected("no-evidence").message ?? "", /缺少独立证据事件 ID/);
    assert.match(rejected("no-evidence").message ?? "", /test_result/);
    const allNonLocal = log.find(item => item.kind === "begin-attempt" && item.name === "all-non-local");
    assert(allNonLocal, "begin_engineering must attempt an all-staging/prod checklist");
    assert.equal(allNonLocal.ok, false, "begin_engineering must reject an all-staging/prod checklist");
    assert.match(allNonLocal.message ?? "", /本地验收至少需要一项/);
    assert(log.some(item => item.kind === "audit" && item.legacy === false && item.verdict === "revise"));
    assert(log.some(item => item.kind === "audit" && item.legacy === false && item.verdict === "pass"));

    const legacyId = await createRoom("旧清单兼容");
    await api(`/api/rooms/${legacyId}/messages`, { body: { text: "LEGACY: 修复旧导出", mode: "work" }, status: 202 });
    const legacy = await complete(legacyId);
    assert(legacy.taskState.finalCommitSha);
    assert(legacy.taskState.worktreePath);
    assert.equal(legacy.taskState.organization!.engineering!.result?.kind, "change");
    assert.equal((await readFile(join(legacy.taskState.worktreePath, "export.csv"), "utf8")).split("\n")[0], "id,name,status");
    const legacyAcceptance = legacy.mainlineView?.acceptance;
    assert(legacyAcceptance);
    assert.equal(legacyAcceptance.structured, false);
    assert.equal(legacyAcceptance.rows.length, 2);
    assert(legacyAcceptance.rows.every(row => row.status === "pending" && row.evidenceEventIds.length === 0 &&
      row.observationEventId === undefined));
    assert.equal(legacyAcceptance.summary.passed, 0);
    assert.equal(legacyAcceptance.summary.blocked, false);
    const legacyAudits = (await allEvents(legacyId)).filter(event => event.kind === "work_audit");
    assert.equal(legacyAudits.length, 1);
    assert.equal((legacyAudits[0]!.payload as EngineeringAudit).items, undefined);
    // 旧文本清单没有逐项索引。核对完整旧回执和最终交付引用的同一审查原件。
    const legacyEngine = legacy.taskState.organization!.engineering!;
    assert.equal(legacyEngine.audit?.eventId, undefined);
    assert.equal(legacyEngine.result!.evidenceEventIds[1], legacyAudits[0]!.id);
    assert.deepEqual(legacyAudits[0]!.payload, { ...legacyEngine.audit, taskSourceEventId: legacy.taskState.taskSourceEventId });

    const structuredDone = await api<RoomView>(`/api/rooms/${structuredId}?includeDiff=false`);
    const org = structuredDone.taskState.organization!;
    const originalRevision = org.engineering!.acceptanceRevision;
    const originalAudit = org.engineering!.audit!;
    const originalEvidence = org.evidence!;
    assert.equal(originalAudit.eventId, passAudit.id);

    await daemon.close();
    await mutateRoom(structuredId, room => {
      const current = room.taskState.organization!;
      return { ...room, taskState: { ...room.taskState, organization: { ...current,
        engineering: { ...current.engineering!, acceptanceRevision: originalRevision + 1 } } } };
    });
    daemon = await startDaemon(data, 0);
    const bumped = await api<RoomView>(`/api/rooms/${structuredId}?includeDiff=false`);
    const bumpedAcceptance = bumped.mainlineView?.acceptance;
    assert(bumpedAcceptance);
    assert.equal(bumpedAcceptance.revision, originalRevision + 1);
    assert(bumpedAcceptance.rows.every(row => row.status === "pending" && row.evidenceEventIds.length === 0 &&
      row.observationEventId === undefined));
    assert.equal(bumpedAcceptance.summary.blocked, true);
    assert.match(bumpedAcceptance.summary.gap ?? "", /本地待验 2 项/);
    assert((await allEvents(structuredId)).some(event => event.id === passAudit.id), "old evidence stays archived");

    const extraRepo = join(root, "extra-candidate");
    await mkdir(extraRepo);
    await git(extraRepo, "init", "--initial-branch=main", "--template=");
    await git(extraRepo, "config", "user.name", "Fixture");
    await git(extraRepo, "config", "user.email", "fixture@example.invalid");
    await writeFile(join(extraRepo, "export.csv"), "id,name,status\n1,alpha,ok\n2,beta,new\n");
    await git(extraRepo, "add", "--all");
    await git(extraRepo, "-c", "commit.gpgsign=false", "commit", "-m", "Extra candidate");
    const fakeTree = await git(extraRepo, "rev-parse", "HEAD^{tree}");
    assert.notEqual(fakeTree, originalAudit.snapshot.worktreeTree);
    await daemon.close();
    await mutateRoom(structuredId, room => {
      const current = room.taskState.organization!;
      const result = current.engineering!.result!;
      return { ...room, taskState: { ...room.taskState, organization: { ...current,
        evidence: { ...originalEvidence, tree: fakeTree },
        engineering: { ...current.engineering!, acceptanceRevision: originalRevision, audit: originalAudit,
          result: { ...result, snapshot: { ...originalAudit.snapshot, worktreeTree: fakeTree } } } } } };
    });
    daemon = await startDaemon(data, 0);
    const changed = await api<RoomView>(`/api/rooms/${structuredId}?includeDiff=false`);
    const changedAcceptance = changed.mainlineView?.acceptance;
    assert(changedAcceptance);
    assert.equal(changedAcceptance.candidate, fakeTree);
    assert(changedAcceptance.rows.every(row => row.status === "pending" && row.evidenceEventIds.length === 0 &&
      row.observationEventId === undefined));
    assert.equal(changedAcceptance.summary.blocked, true);

    await daemon.close();
    await mutateRoom(structuredId, room => {
      const current = room.taskState.organization!;
      const forgedItems = originalAudit.items!.map((item, index) => index === 0
        ? { ...item, status: "pending" as const, evidenceEventIds: [999999] }
        : index === 2 ? { ...item, status: "passed" as const, observation: "本地证据冒充预发布", evidenceEventIds: [passTest.id] } : item);
      return { ...room, taskState: { ...room.taskState, organization: { ...current, evidence: originalEvidence,
        engineering: { ...current.engineering!, acceptanceRevision: originalRevision,
          audit: { ...originalAudit, items: forgedItems },
          result: { ...current.engineering!.result!, snapshot: originalAudit.snapshot } } } } };
    });
    daemon = await startDaemon(data, 0);
    const forged = await api<RoomView>(`/api/rooms/${structuredId}?includeDiff=false`);
    const forgedAcceptance = forged.mainlineView?.acceptance;
    assert(forgedAcceptance);
    assert.equal(forgedAcceptance.rows[0]!.status, "passed");
    assert.deepEqual(forgedAcceptance.rows[0]!.evidenceEventIds, [passTest.id]);
    assert.equal(forgedAcceptance.rows[0]!.observationEventId, passAudit.id);
    assert.equal(forgedAcceptance.rows[1]!.status, "passed");
    assert.equal(forgedAcceptance.rows[2]!.status, "shelved", "room snapshot items must not override the audit event");
    assert.deepEqual(forgedAcceptance.rows[2]!.evidenceEventIds, []);
    assert.equal(forgedAcceptance.rows[2]!.observationEventId, undefined);
    assert.equal(forgedAcceptance.summary.blocked, false);

    await daemon.close();
    let oldAuditEventId = 0;
    let historicalAuditEventId = 0;
    let oldAuditState: AuditPayload | undefined;
    let historicalAuditState: AuditPayload | undefined;
    const store = new Store(join(data, "data.sqlite"));
    try {
      const room = store.rooms.getRoom(structuredId);
      assert(room, "structured room must exist");
      const current = room.taskState.organization!;
      const base = passPayload;
      const { itemsEvidenceVersion: _itemsEvidenceVersion, ...legacyBase } = base;
      const acceptanceContext = { roomId: structuredId, workspaceId: workspace.id,
        taskSourceEventId: structured.taskState.taskSourceEventId, acceptanceRevision: engine.acceptanceRevision,
        candidate: passPayload.snapshot };
      const selfAudit: EngineeringAudit = { ...base,
        items: base.items!.map((item, index) => index === 0 ? { ...item, evidenceEventIds: [passAudit.id] } : item) };
      assert.throws(() => validateAuditItems({ acceptance: engine.acceptance, items: selfAudit.items, verdict: "pass",
        context: acceptanceContext, store }), /真实独立证据/);
      assert.match(checklistAcceptanceError({ acceptance: engine.acceptance, audit: selfAudit,
        auditEventId: passAudit.id, store, context: acceptanceContext }) ?? "", /真实独立证据/);
      const prepared = prepareWorkContext(store, room, { throughEventId: passAudit.id, sourceEventIds: [passAudit.id] });
      const packet = JSON.parse(/<work_context>\n[^\n]+\n([^\n]+)\n<\/work_context>/u.exec(prepared.prompt)![1]!) as {
        sources: Array<{ eventId: number; evidence?: { environment?: string; items?: unknown[] } }>;
      };
      const contextAudit = packet.sources.find(source => source.eventId === passAudit.id);
      assert.equal(contextAudit?.evidence?.environment, "local");
      assert.equal(contextAudit?.evidence?.items?.length, 4);
      const rawTest = passTest.payload as TestPayload;
      assert.equal(rawTest.head, passPayload.snapshot.head);
      assert.equal(rawTest.indexTree, passPayload.snapshot.indexTree);
      const nextHead = structured.taskState.finalCommitSha!;
      assert.notEqual(nextHead, rawTest.head);
      assert.equal(await git(repo, "rev-parse", nextHead + "^{tree}"), rawTest.tree);
      const otherCandidate = { ...passPayload.snapshot, head: nextHead };
      const passCommand = (passTest.payload as { command: { command: string; args: string[] } }).command;
      const verificationFor = (head: string) => store.roomEvents.workVerificationEvent(structuredId, taskSourceEventId,
        passPayload.snapshot.worktreeTree, engine.acceptanceRevision, passCommand, undefined, head, passPayload.snapshot.indexTree);
      assert.equal(verificationFor(passPayload.snapshot.head)?.id, passTest.id);
      assert.equal(verificationFor(nextHead), undefined);
      assert.throws(() => validateAuditItems({ acceptance: engine.acceptance, items: passPayload.items, verdict: "pass",
        context: { ...acceptanceContext, candidate: otherCandidate }, store }), /真实独立证据/);
      const { head: _head, indexTree: _index, ...legacyPayload } = rawTest;
      const legacyTest = store.roomEvents.appendEvent(room, { kind: "test_result", actorType: "system", actorId: "daemon",
        contentText: passTest.contentText, payload: legacyPayload });
      const legacyItems = base.items!.map((item, index) => index < 2
        ? { ...item, evidenceEventIds: [legacyTest.id] } : item);
      assert.doesNotThrow(() => validateAuditItems({ acceptance: engine.acceptance, items: legacyItems, verdict: "pass",
        context: acceptanceContext, store }));
      const oldItems = base.items!.map(item => item.stage === "local"
        ? { ...item, status: "passed" as const, evidenceEventIds: undefined }
        : item);
      const oldPayload: AuditPayload = {
        ...legacyBase, items: oldItems,
        ...(room.taskState.taskSourceEventId !== undefined && { taskSourceEventId: room.taskState.taskSourceEventId }),
      };
      const oldEvent = store.roomEvents.appendEvent(room, { kind: "work_audit", actorType: "system", actorId: "daemon",
        contentText: "旧版结构化审查没有独立证据", payload: oldPayload });
      oldAuditEventId = oldEvent.id;
      oldAuditState = { ...legacyBase, items: oldItems, eventId: oldEvent.id };
      const historicalItems = base.items!.map((item, index) => index === 0
        ? { ...item, status: "passed" as const, evidenceEventIds: [passAudit.id] }
        : index === 1 ? { ...item, status: "passed" as const, evidenceEventIds: [passTest.id] } : item);
      const historicalPayload: AuditPayload = {
        ...legacyBase, items: historicalItems,
        ...(room.taskState.taskSourceEventId !== undefined && { taskSourceEventId: room.taskState.taskSourceEventId }),
      };
      const historicalEvent = store.roomEvents.appendEvent(room, { kind: "work_audit", actorType: "system", actorId: "daemon",
        contentText: "旧版结构化审查引用另一审查", payload: historicalPayload });
      historicalAuditEventId = historicalEvent.id;
      historicalAuditState = { ...legacyBase, items: historicalItems, eventId: historicalEvent.id };
      assert.match(checklistAcceptanceError({ acceptance: engine.acceptance, audit: historicalPayload,
        auditEventId: historicalEvent.id, store, context: acceptanceContext }) ?? "", /真实独立证据/);
      store.rooms.updateRoom({ ...room, taskState: { ...room.taskState, organization: { ...current,
        engineering: { ...current.engineering!, audit: historicalAuditState } } } });
      const now = Date.now();
      store.rooms.createRoom({ id: "empty-checklist", workspaceId: workspace.id, title: "空清单", status: "idle",
        createdAt: now, updatedAt: now, taskState: { roomId: "empty-checklist", mandateEpoch: 1, inboxGroup: "idle", team,
          organization: { flowVersion: 9, request: "空清单", revisionCount: 0, phase: "astra", nodes: [],
            engineering: { stage: "understand", acceptance: [], acceptanceRevision: 0 } } } });
    } finally {
      store.close();
    }
    daemon = await startDaemon(data, 0);
    const historical = await api<RoomView>(`/api/rooms/${structuredId}?includeDiff=false`);
    const historicalAcceptance = historical.mainlineView?.acceptance;
    assert(historicalAcceptance);
    assert.deepEqual(historicalAcceptance.rows.map(row => row.status), ["pending", "passed", "shelved", "pending"]);
    assert.deepEqual(historicalAcceptance.rows[0]!.evidenceEventIds, []);
    assert.equal(historicalAcceptance.rows[0]!.observationEventId, historicalAuditEventId);
    assert.deepEqual(historicalAcceptance.rows[1]!.evidenceEventIds, [passTest.id]);
    assert.equal(historicalAcceptance.rows[1]!.observationEventId, historicalAuditEventId);
    assert.equal(historicalAcceptance.summary.blocked, true);
    await daemon.close();
    const restore = new Store(join(data, "data.sqlite"));
    try {
      const room = restore.rooms.getRoom(structuredId);
      assert(room);
      const current = room.taskState.organization!;
      restore.rooms.updateRoom({ ...room, taskState: { ...room.taskState, organization: { ...current,
        engineering: { ...current.engineering!, audit: oldAuditState! } } } });
    } finally {
      restore.close();
    }
    daemon = await startDaemon(data, 0);
    const oldEvidence = await api<RoomView>(`/api/rooms/${structuredId}?includeDiff=false`);
    const oldAcceptance = oldEvidence.mainlineView?.acceptance;
    assert(oldAcceptance);
    assert.deepEqual(oldAcceptance.rows.map(row => row.status), ["pending", "pending", "shelved", "pending"]);
    assert(oldAcceptance.rows.slice(0, 2).every(row => row.evidenceEventIds.length === 0 && row.observationEventId === oldAuditEventId));
    assert.equal(oldAcceptance.rows[0]!.observationEventId, oldAuditEventId);
    assert.equal(oldAcceptance.summary.blocked, true);
    const empty = await api<RoomView>("/api/rooms/empty-checklist?includeDiff=false");
    const emptyAcceptance = empty.mainlineView?.acceptance;
    assert(emptyAcceptance);
    assert.equal(emptyAcceptance.rows.length, 0);
    assert.equal(emptyAcceptance.stages.length, 0);
    assert.equal(emptyAcceptance.summary.total, 0);
    assert.equal(emptyAcceptance.summary.blocked, true);
    assert.equal(emptyAcceptance.summary.gap, "清单为空");

    const recoveryId = await createRoom("旧审查恢复");
    await api(`/api/rooms/${recoveryId}/messages`, { body: { text: "RECOVER-ACCEPT: 修复导出", mode: "work" }, status: 202 });
    const paused = await waitForRoom(recoveryId, room => room.status === "paused" && !room.hasActiveJob &&
      room.taskState.organization?.engineering?.stage === "accept", "recovery room must pause before acceptance");
    assert.equal(paused.taskState.organization?.phase, "review");
    assert.match(paused.taskState.pauseReason ?? "", /Astra must record the engineering acceptance/);
    assert.equal(paused.taskState.organization?.engineering?.result, undefined);
    assert.equal(paused.taskState.finalCommitSha, undefined);
    const pausedEvents = await allEvents(recoveryId);
    const recoveryPassAudits = pausedEvents.filter(event => event.kind === "work_audit" &&
      (event.payload as { verdict?: string }).verdict === "pass");
    assert.equal(recoveryPassAudits.length, 1);
    const recoveryPass = recoveryPassAudits[0]!;
    assert.equal(paused.taskState.organization!.engineering!.audit?.eventId, recoveryPass.id);
    const recoveryBase = recoveryPass.payload as AuditPayload;
    assert.equal(recoveryBase.items?.length, 4);
    const testsBeforeRecovery = pausedEvents.filter(event => event.kind === "test_result").length;
    assert.equal(testsBeforeRecovery, 2);
    let oldRecoveryEventId = 0;
    await daemon.close();
    const recoveryStore = new Store(join(data, "data.sqlite"));
    try {
      const room = recoveryStore.rooms.getRoom(recoveryId);
      assert(room);
      const current = room.taskState.organization!;
      const { itemsEvidenceVersion: _itemsEvidenceVersion, ...legacyRecoveryBase } = recoveryBase;
      const oldItems = recoveryBase.items!.map(item => item.stage === "local"
        ? { ...item, status: "passed" as const, evidenceEventIds: undefined } : item);
      const oldPayload: AuditPayload = {
        ...legacyRecoveryBase, items: oldItems,
        ...(room.taskState.taskSourceEventId !== undefined && { taskSourceEventId: room.taskState.taskSourceEventId }),
      };
      const oldEvent = recoveryStore.roomEvents.appendEvent(room, { kind: "work_audit", actorType: "system",
        actorId: "daemon", contentText: "旧版缺少独立证据的验收审查", payload: oldPayload });
      oldRecoveryEventId = oldEvent.id;
      recoveryStore.rooms.updateRoom({ ...room, status: "paused", updatedAt: Date.now(), taskState: {
        ...room.taskState,
        organization: { ...current, phase: "review",
          engineering: { ...current.engineering!, stage: "accept", audit: { ...oldPayload, eventId: oldEvent.id } } },
      } });
    } finally {
      recoveryStore.close();
    }
    await writeFile(join(root, "recover-accept"), "ready");
    daemon = await startDaemon(data, 0);
    await api(`/api/rooms/${recoveryId}/resume`, { method: "POST", body: { target: "organization" }, status: 202 });
    const recovered = await complete(recoveryId);
    assert.equal(recovered.taskState.organization!.engineering!.result?.kind, "change");
    assert(recovered.taskState.finalCommitSha);
    assert.equal(recovered.mainlineView?.acceptance?.summary.blocked, false);
    const recoveredEvents = await allEvents(recoveryId);
    assert.equal(recoveredEvents.filter(event => event.kind === "test_result").length, testsBeforeRecovery,
      "recovery must reuse the existing final verification");
    const finalAuditId = recovered.taskState.organization!.engineering!.audit!.eventId;
    assert(finalAuditId !== undefined && finalAuditId !== oldRecoveryEventId);
    const finalAudit = recoveredEvents.find(event => event.id === finalAuditId);
    assert(finalAudit);
    assert.equal(finalAudit.kind, "work_audit");
    const finalPayload = finalAudit.payload as AuditPayload;
    assert.equal(finalPayload.verdict, "pass");
    const latestTest = recoveredEvents.filter(event => event.kind === "test_result").at(-1)!;
    assert.equal(finalPayload.items![0]!.status, "passed");
    assert.equal(finalPayload.items![1]!.status, "passed");
    assert.deepEqual(finalPayload.items![0]!.evidenceEventIds, [latestTest.id]);
    assert.deepEqual(finalPayload.items![1]!.evidenceEventIds, [latestTest.id]);
    assert(finalAudit.id > oldRecoveryEventId, "recovery must run a fresh independent audit");

    console.log("PASS acceptance checklist: real Git export missing a column despite exit 0 was caught by per-item audit, passed items cite independent test_result evidence and keep review observations separate, missing/invalid/self/other-environment evidence rejected, all-non-local begin and old no-evidence or work_audit-evidence structured records stayed blocked, legacy accept-stage recovery reran audit with existing verification, shelved/candidate/revision/restart/legacy/empty cases held.");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === fixtureFlag) await fixturePeer(process.argv[3] === "reviewer" ? "reviewer" : "astra", process.argv[4]!);
else await verify();
