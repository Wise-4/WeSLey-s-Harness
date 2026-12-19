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
    return await response.json() as { result?: { tools?: { name: string }[]; isError?: boolean; content?: { text?: string }[] }; error?: unknown };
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
      const tools = (await rpc("tools/list", {})).result!.tools!.map(item => item.name);
      const send = (text: string) => client.notify(methods.client.session.update, { sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
      let text = "Done";
      if (tools.includes("begin_engineering")) {
        const reviewerRoleId = roster(prompt).neonRoleId!;
        const legacy = prompt.includes("LEGACY:");
        await call("begin_engineering", { acceptance: legacy
          ? ["导出文件包含 id、name、status 三列", "导出校验命令退出码为 0"] : localItems, reviewerRoleId });
        await log({ handle, kind: "begin", legacy });
        text = "已冻结验收清单";
      } else if (tools.includes("assign_workers")) {
        const check = 'import { readFileSync } from "node:fs";\nconst text = readFileSync("export.csv", "utf8");\nif (!text.trim()) process.exit(1);\n';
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
        const { acceptance } = JSON.parse(checklistLine) as { acceptance: Array<string | { item: string; stage: string }> };
        const legacy = acceptance.every(entry => typeof entry === "string");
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
          const attempt = async (name: string, payload: object) => {
            const result = await tryCall("submit_audit", payload);
            await log({ handle, kind: "audit-attempt", name, ok: result.ok, message: result.text.slice(0, 300) });
            assert(!result.ok, name + " must be rejected before recording an audit");
          };
          await attempt("missing-items", { verdict: "pass", summary: "缺少逐项结论", findings: [], coverage });
          await attempt("local-pending", { verdict: "pass", summary: "本地事项未通过", findings: [], coverage: {
            ...coverage, functional: { status: "passed", detail: "命令通过" } }, items: [
            { index: 0, status: "pending", observation: "尚未核对导出列" },
            { index: 1, status: "passed", observation: "check.mjs 退出码 0" },
            { index: 2, status: "pending", observation: "待预发布环境验证" },
            { index: 3, status: "pending", observation: "待生产环境验证" },
          ] });
          await attempt("staging-passed", { verdict: "pass", summary: "越权代验", findings: [], coverage, items: [
            { index: 0, status: "passed", observation: "export.csv 表头含 id,name,status" },
            { index: 1, status: "passed", observation: "check.mjs 退出码 0" },
            { index: 2, status: "passed", observation: "用本地证据放行预发布" },
            { index: 3, status: "pending", observation: "待生产环境验证" },
          ] });
          await attempt("bad-evidence", { verdict: "pass", summary: "引用不存在的证据", findings: [], coverage, items: [
            { index: 0, status: "passed", observation: "引用不存在的证据", evidenceEventIds: [999999] },
            { index: 1, status: "passed", observation: "check.mjs 退出码 0" },
            { index: 2, status: "pending", observation: "待预发布环境验证" },
            { index: 3, status: "pending", observation: "待生产环境验证" },
          ] });
          await call("submit_audit", { verdict: "revise", summary: "导出缺少 status 列，退出码 0 不代表产物正确",
            findings: ["export.csv 表头只有 id,name"], coverage, items: [
              { index: 0, status: "failed", observation: "export.csv 表头只有 id,name，缺少 status 列" },
              { index: 1, status: "passed", observation: "check.mjs 退出码为 0，但只确认文件存在" },
              { index: 2, status: "pending", observation: "待预发布环境验证" },
              { index: 3, status: "pending", observation: "待生产环境验证" },
            ] });
          await log({ handle, kind: "audit", legacy: false, verdict: "revise" });
          text = "审查要求补齐导出列";
        } else {
          await call("submit_audit", { verdict: "pass", summary: "导出列完整，本地验收通过；预发布与生产待后续环境核对",
            findings: [], coverage, items: [
              { index: 0, status: "passed", observation: "export.csv 表头包含 id,name,status" },
              { index: 1, status: "passed", observation: "check.mjs 退出码为 0" },
              { index: 2, status: "pending", observation: "待预发布环境验证" },
              { index: 3, status: "pending", observation: "待生产环境验证" },
            ] });
          await log({ handle, kind: "audit", legacy: false, verdict: "pass" });
          text = "本地验收通过";
        }
      } else if (tools.includes("accept_result")) {
        await call("accept_result", { summary: "导出已包含全部列，本地验收通过；预发布与生产待后续环境核对。" });
        await log({ handle, kind: "accept" });
        text = "已验收";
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
    type AuditPayload = EngineeringAudit & { taskSourceEventId?: number; environment?: string };
    const revisePayload = reviseAudit.payload as AuditPayload;
    const passPayload = passAudit.payload as AuditPayload;
    assert.equal(revisePayload.verdict, "revise");
    assert.equal(revisePayload.items?.length, 4);
    assert.equal(revisePayload.items![0]!.status, "failed");
    assert.equal(revisePayload.items![1]!.status, "passed");
    assert.equal(revisePayload.items![2]!.status, "pending");
    assert.equal(revisePayload.items![3]!.status, "pending");
    assert.equal(passPayload.verdict, "pass");
    assert.equal(passPayload.environment, "local");
    assert.equal(passPayload.items![0]!.status, "passed");
    assert.equal(passPayload.items![2]!.status, "pending");
    const tests = events.filter(event => event.kind === "test_result");
    assert.equal(tests.length, 2, "both command runs exited 0 even though the first artifact was incomplete");
    for (const test of tests) assert.equal((test.payload as { code?: number; timedOut?: boolean }).code, 0);

    const acceptance = structured.mainlineView?.acceptance;
    assert(acceptance, "mainlineView must carry the checklist");
    assert.equal(acceptance.structured, true);
    assert.equal(acceptance.revision, engine.acceptanceRevision);
    assert.equal(acceptance.candidate, passPayload.snapshot.worktreeTree);
    assert.deepEqual(acceptance.rows.map(row => [row.stage, row.status]), [
      ["local", "passed"], ["local", "passed"], ["staging", "pending"], ["prod", "pending"],
    ]);
    assert.deepEqual(acceptance.rows[0]!.evidenceEventIds, [passAudit.id]);
    assert.deepEqual(acceptance.rows[1]!.evidenceEventIds, [passAudit.id]);
    assert.deepEqual(acceptance.rows[2]!.evidenceEventIds, []);
    assert.deepEqual(acceptance.rows[3]!.evidenceEventIds, []);
    assert.deepEqual(acceptance.stages.map(stage => [stage.stage, stage.passed, stage.pending, stage.total]), [
      ["local", 2, 0, 2], ["staging", 0, 1, 1], ["prod", 0, 1, 1],
    ]);
    assert.deepEqual(acceptance.summary, { total: 4, passed: 2, failed: 0, shelved: 0, pending: 2,
      localTotal: 2, localPassed: 2, blocked: false });

    const log = (await readFile(join(root, "acceptance-log.jsonl"), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as FixtureLog);
    for (const name of ["missing-items", "local-pending", "staging-passed", "bad-evidence"]) {
      const entry = log.find(item => item.name === name);
      assert(entry && entry.ok === false, "submit_audit must reject " + name);
    }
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
    assert(legacyAcceptance.rows.every(row => row.status === "pending" && row.evidenceEventIds.length === 0));
    assert.equal(legacyAcceptance.summary.passed, 0);
    assert.equal(legacyAcceptance.summary.blocked, false);
    const legacyAudits = (await allEvents(legacyId)).filter(event => event.kind === "work_audit");
    assert.equal(legacyAudits.length, 1);
    assert.equal((legacyAudits[0]!.payload as EngineeringAudit).items, undefined);

    const structuredDone = await api<RoomView>(`/api/rooms/${structuredId}?includeDiff=false`);
    const org = structuredDone.taskState.organization!;
    const originalRevision = org.engineering!.acceptanceRevision;
    const originalAudit = org.engineering!.audit!;
    const originalEvidence = org.evidence!;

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
    assert(bumpedAcceptance.rows.every(row => row.status === "pending" && row.evidenceEventIds.length === 0));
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
    assert(changedAcceptance.rows.every(row => row.status === "pending" && row.evidenceEventIds.length === 0));
    assert.equal(changedAcceptance.summary.blocked, true);

    await daemon.close();
    await mutateRoom(structuredId, room => {
      const current = room.taskState.organization!;
      const forgedItems = originalAudit.items!.map((item, index) => index === 2
        ? { ...item, status: "passed" as const, observation: "本地证据冒充预发布", evidenceEventIds: [passAudit.id] } : item);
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
    assert.equal(forgedAcceptance.rows[1]!.status, "passed");
    assert.equal(forgedAcceptance.rows[2]!.status, "pending", "local evidence must not pass a staging item");
    assert.deepEqual(forgedAcceptance.rows[2]!.evidenceEventIds, []);
    assert.equal(forgedAcceptance.summary.blocked, false);

    await daemon.close();
    const store = new Store(join(data, "data.sqlite"));
    try {
      const now = Date.now();
      store.rooms.createRoom({ id: "empty-checklist", workspaceId: workspace.id, title: "空清单", status: "idle",
        createdAt: now, updatedAt: now, taskState: { roomId: "empty-checklist", mandateEpoch: 1, inboxGroup: "idle", team,
          organization: { flowVersion: 9, request: "空清单", revisionCount: 0, phase: "astra", nodes: [],
            engineering: { stage: "understand", acceptance: [], acceptanceRevision: 0 } } } });
    } finally {
      store.close();
    }
    daemon = await startDaemon(data, 0);
    const empty = await api<RoomView>("/api/rooms/empty-checklist?includeDiff=false");
    const emptyAcceptance = empty.mainlineView?.acceptance;
    assert(emptyAcceptance);
    assert.equal(emptyAcceptance.rows.length, 0);
    assert.equal(emptyAcceptance.stages.length, 0);
    assert.equal(emptyAcceptance.summary.total, 0);
    assert.equal(emptyAcceptance.summary.blocked, true);
    assert.equal(emptyAcceptance.summary.gap, "清单为空");

    console.log("PASS acceptance checklist: real Git export missing a column despite exit 0 was caught by per-item audit, invalid/missing/other-environment evidence rejected, candidate and revision changes invalidated old evidence, legacy string checklists still completed and empty checklists stayed blocked.");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === fixtureFlag) await fixturePeer(process.argv[3] === "reviewer" ? "reviewer" : "astra", process.argv[4]!);
else await verify();
