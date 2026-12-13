import { auditResult } from "./fixtures/engineering.js";
import { launchTestBrowser } from "./fixtures/test-browser.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, type NewSessionRequest } from "@agentclientprotocol/sdk/unstable";
import { summarizeWorkerAttempts, type RoleProfile, type WorkerFeedback } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomEvent, type RoomRecord } from "../../packages/server/src/storage/store.js";

// Run after the Web build. A real Chrome executable is required.
// MYHARNESS_CHROMIUM_EXECUTABLE=/path/to/chrome node --import tsx scripts/integration/wave2-worker-feedback.ts
const run = promisify(execFile);
const workerPrompt = 'WORKER_PRIVATE "implementation"\nPrivate worker instructions.';
const astraPrompt = "ASTRA_OWN_ROLE_INSTRUCTIONS";
const neonPrompt = "NEON_OWN_ROLE_INSTRUCTIONS";
const operatorPreference = "Prefer included quota for otherwise comparable workers.";
const workerNote = "Check the conflict-prone shared file before spawning a second editor.";
const editedNote = "Operator adjusted the routing note.";
const saveNoteTool = "save_worker_experience";
const routing = { capabilityLabel: "Portable test fixtures", cost: "included" };
const test = (mode: string) => ({ command: process.execPath, args: ["check.mjs", mode] });
type Scenario = "batch" | "failed-test" | "empty" | "timeout" | "fault" | "repeat" | "isolated" | "cleared";
type Scene = { scenario: Scenario; roles: Record<string, string>; foreignNode?: string };
type Snapshot = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[] };

function rpc(url: string, method: string, params: unknown) {
  return fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8_000) });
}

async function fixture(handle: string, root: string) {
  let cwd = "";
  let sessionId = "";
  let url = "";
  let mode = "readonly";
  const log = (name: string, text: string) => writeFile(join(root, name), text);
  const options = handle === "worker" ? [{ id: "model", name: "Model", type: "select" as const, currentValue: "fixture-engine",
    options: [{ value: "fixture-engine", name: "Fixture" }] }, { id: "effort", name: "Effort", type: "select" as const,
      currentValue: "high", options: [{ value: "high", name: "High" }] }] : undefined;
  const setup = (params: Pick<NewSessionRequest, "cwd" | "mcpServers">) => {
    cwd = params.cwd;
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    url = server.url;
    return { configOptions: options, modes: { currentModeId: mode, availableModes: [
      { id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" },
    ] } };
  };
  async function call(name: string, args: unknown, allowed = true) {
    const response = await rpc(url, "tools/call", { name, arguments: args });
    assert.equal(response.status, 200, name);
    const result = await response.json() as { result?: { isError?: boolean }; error?: unknown };
    assert.equal(!!result.result && !result.result.isError && !result.error, allowed, JSON.stringify({ name, result }));
  }

  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    sessionId = randomUUID();
    return { sessionId, ...setup(params) };
  }).onRequest(methods.agent.session.load, async ({ params }) => {
    if (params.sessionId === "legacy-astra-session") await log("legacy-load", params.sessionId);
    assert.notEqual(params.sessionId, "legacy-astra-session", "Astra reloaded a session containing the old roster");
    sessionId = params.sessionId;
    return setup(params);
  }).onRequest(methods.agent.session.setMode, ({ params }) => {
    mode = params.modeId;
    return {};
  }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const { scenario, roles, foreignNode } = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
    const prompt = params.prompt.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
    const response = await rpc(url, "tools/list", {});
    assert.equal(response.status, 200);
    const { result } = await response.json() as { result: { tools: { name: string }[] } };
    const names = result.tools.map(({ name }) => name);
    let message = `Completed ${handle}`;
    if (names.includes("assign_astra")) {
      assert(!names.includes(saveNoteTool));
      assert(prompt.includes(JSON.stringify(workerPrompt)));
      await call(saveNoteTool, { nodeId: randomUUID(), note: "unauthorized", expectedRevision: 0 }, false);
      await call("assign_astra", { background: `Assignment echo ${workerPrompt}`, goal: scenario + " database",
        constraints: [JSON.stringify(workerPrompt)], preferences: operatorPreference });
      message = `History echo ${workerPrompt}`;
    } else if (names.includes("begin_engineering")) {
      assert(!prompt.includes("WORKER_PRIVATE") && !prompt.includes(neonPrompt));
      await call("begin_engineering", { acceptance: [scenario], reviewerRoleId: roles.neon });
    } else if (names.includes("assign_workers")) {
      assert(names.includes(saveNoteTool));
      assert(!prompt.includes("WORKER_PRIVATE") && !prompt.includes(neonPrompt), prompt);
      assert(prompt.includes(operatorPreference));
      assert(prompt.includes("database"), "Short role prompts must preserve words inside engineering goals");
      if (scenario === "batch" && !prompt.includes("Worker batch ")) assert(prompt.includes(astraPrompt));
      const roster = JSON.parse(prompt.split("\n").find((line) => line.startsWith("{") && line.includes('"workerSampleLimit":'))!) as {
        roles: Array<{ id: string; handle: string; model: string | null; routing?: typeof routing; eligibleForAssignment: boolean;
          experience?: WorkerFeedback["experience"]; combinations?: Array<{ kind: string; nodes: number; reworks: number;
            tests: { passed: number; failed: number; unknown: number }; totalDurationMs: number; conflicts: number }> }>;
      };
      const worker = roster.roles.find(({ id }) => id === roles.worker)!;
      assert.deepEqual(worker.routing, routing);
      assert.equal(worker.model, "fixture-engine");
      assert(worker.eligibleForAssignment);
      assert(!roster.roles.find(({ id }) => id === roles.other)?.eligibleForAssignment);
      assert(!("rolePrompt" in worker) && !("displayName" in worker));
      const performance = worker.combinations!.find(group => group.kind === "implementation");
      const assign = (key: string, title: string) => ({ roleId: roles.worker, task: title,
        planItemKey: key, writeScope: [key + ".txt"], rationale: "Record independent evidence for " + key });
      const experience = worker.experience!;
      if (scenario === "batch") {
        if (!performance) {
          assert.deepEqual(worker.combinations, []);
          await call("assign_workers", { tasks: [{ ...assign("other", "Ineligible"), roleId: roles.other }] }, false);
          await call("assign_workers", { tasks: [{ ...assign("unknown", "Invalid rework"), reworkOf: randomUUID() }] }, false);
          // Different declared scopes touch one generated file. The second output must be reconciled.
          await call("assign_workers", { tasks: [
            { ...assign("pass", "Write pass"), test: test("pass") },
            assign("conflict", "Write conflict"), assign("untested", "Write untested"),
          ] });
        } else if (performance.reworks === 0) {
          assert.deepEqual(performance.tests, { passed: 1, failed: 0, unknown: 2 });
          assert.equal(performance.conflicts, 1);
          const conflict = /Resolve child ([a-f0-9-]{36}) manually/u.exec(prompt)?.[1];
          assert(conflict);
          await call("assign_workers", { tasks: [{ ...assign("repair", "Write repair"), reworkOf: conflict }] });
        } else if (!await readFile(join(root, "resolved"), "utf8").catch(() => "")) {
          await call("resolve_worker", { planItemKey: "conflict", test: test("integrated") });
          await log("resolved", "yes");
        } else {
          assert.deepEqual(performance.tests, { passed: 1, failed: 0, unknown: 3 });
          assert.equal(performance.nodes, 4);
          assert(performance.totalDurationMs > 0);
          const outputs = JSON.parse(prompt.split("\n").find(line => line.startsWith('[{"id":'))!) as { id: string; stage: string }[];
          const first = outputs.find(node => node.stage === "merged")!.id;
          await call(saveNoteTool, { nodeId: randomUUID(), note: "not a worker", expectedRevision: experience.revision }, false);
          const note = { nodeId: first, note: workerNote, expectedRevision: experience.revision };
          await call(saveNoteTool, note);
          await call(saveNoteTool, note, false);
          await log("expired-token", url);
          await call("report", { summary: "Independent evidence and integrated regression", test: test("integrated") });
        }
      } else if (scenario === "failed-test") {
        await call("assign_workers", { tasks: [{ ...assign("fail", "Write fail"), test: test("fail") }] });
      } else if (["empty", "fault", "timeout"].includes(scenario)) {
        await call("assign_workers", { tasks: [assign(scenario, `Trigger ${scenario}`)] });
      } else {
        if (scenario === "repeat") {
          assert.equal(experience.note, workerNote);
          assert.equal(performance?.nodes, 8);
        } else if (scenario === "isolated") {
          assert.equal(experience.note, "");
          assert.deepEqual(worker.combinations, []);
        } else {
          assert.equal(experience.note, "");
          assert.equal(performance?.nodes, 8);
        }
        await call(saveNoteTool, { nodeId: foreignNode, note: "foreign node", expectedRevision: experience.revision }, false);
        await writeFile(join(cwd, scenario + ".txt"), scenario);
        await call("report", { summary: `Verified ${scenario}`, test: test(scenario) });
      }
    } else if (names.includes("submit_audit")) {
      assert(!names.includes(saveNoteTool));
      await call("submit_audit", auditResult(prompt, "Verified fixture delivery"));
    } else if (names.includes("accept_result")) {
      await call("accept_result", { summary: "Verified fixture delivery" });
    } else if (handle !== "neon") {
      assert.equal(handle, "worker");
      assert(prompt.includes(workerPrompt));
      assert(!names.includes(saveNoteTool));
      await call(saveNoteTool, { nodeId: randomUUID(), note: "unauthorized", expectedRevision: 0 }, false);
      if (scenario === "empty") return { stopReason: "end_turn" };
      if (scenario === "fault") throw new Error("Fixture provider failure");
      if (scenario === "timeout") await new Promise(() => {});
      const assignment = /Write (pass|fail|conflict|untested|repair)\n\n\{"planItemKey":/u.exec(prompt)?.[1];
      assert(assignment);
      await writeFile(join(cwd, ["pass", "conflict", "fail"].includes(assignment) ? "shared.txt" : assignment + ".txt"), assignment);
      message = `Wrote ${assignment}`;
    }
    await client.notify(methods.client.session.update, { sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: message } } });
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function waitFor<T>(label: string, check: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const result = await check();
    if (result !== undefined) return result;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function browserCheck(url: string, workspace: string) {
  const web = new URL("../../packages/web/", import.meta.url);
  const { preview } = await import(createRequire(new URL("package.json", web)).resolve("vite"));
  const server = await preview({ root: fileURLToPath(web), configFile: false, preview: {
    host: "127.0.0.1", port: 0, proxy: {
      "/api": { target: url, changeOrigin: true, bypass: (request: import("node:http").IncomingMessage) => {
        if (request.headers.origin) request.headers.origin = new URL(url).origin;
      } },
      "/ws": { target: url, changeOrigin: true, ws: true, rewriteWsOrigin: true },
    },
  } });
  try {
    const browser = await launchTestBrowser();
    try {
      const page = await browser.newPage();
      await page.goto(server.resolvedUrls.local[0] + "?workspace=" + workspace);
      await page.getByRole("button", { name: "角色管理", exact: true }).click();
      await page.locator(".harness-role-item").filter({ hasText: "@worker" }).click();
      const note = page.locator('input[name="workerExperience"]');
      await waitFor("workspace note", async () => await note.inputValue() === workerNote || undefined);
      assert.equal(await page.locator("[name=capabilityLabel]").inputValue(), routing.capabilityLabel);
      assert.match(await page.locator("dialog").innerText(), /独立测试通过 1，失败 1，未知 6/u);
      await note.fill(editedNote);
      await page.getByRole("button", { name: "保存经验" }).click();
      await page.getByText(/操作者更新/u).waitFor();
      assert.equal(await note.inputValue(), editedNote);
      await page.getByRole("button", { name: "清空经验" }).click();
      await waitFor("cleared note", async () => await note.inputValue() === "" || undefined);
    } finally { await browser.close(); }
  } finally { await server.close(); }
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-worker-feedback-")));
  const data = join(root, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const previousTimeout = process.env.MYHARNESS_ACP_TURN_TIMEOUT_MS;
  process.env.MYHARNESS_ACP_TURN_TIMEOUT_MS = "4500";
  try {
    daemon = await startDaemon(data, 0);
    async function api<T>(path: string, expected: number, method = "GET", body?: unknown, origin?: string) {
      const response = await fetch(daemon!.url + "/api" + path, { method, signal: AbortSignal.timeout(8000),
        headers: { "Content-Type": "application/json", ...(origin && { Origin: origin }) },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await response.text();
      assert.equal(response.status, expected, `${method} ${path}: ${text}`);
      return JSON.parse(text) as T;
    }
    async function workspace(name: string) {
      const repoRoot = join(root, name);
      const git = (...args: string[]) => run("git", args, { cwd: repoRoot, windowsHide: true });
      await mkdir(repoRoot);
      await git("init", "--initial-branch=main", "--template=");
      await writeFile(join(repoRoot, "check.mjs"), [
        'import assert from "node:assert/strict"; import { readFileSync } from "node:fs";',
        'const mode = process.argv[2]; const read = file => readFileSync(file, "utf8");',
        'if (mode === "pass" || mode === "fail") { assert.equal(read("shared.txt"), mode); if (mode === "fail") process.exit(7); }',
        'else if (mode === "integrated") { assert.equal(read("shared.txt"), "pass"); assert.equal(read("untested.txt"), "untested"); assert.equal(read("repair.txt"), "repair"); }',
        'else assert.equal(read(mode + ".txt"), mode);',
      ].join("\n"));
      await git("add", "--all");
      await git("-c", "user.name=Harness", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
      return (await api<{ id: string }>("/workspaces", 201, "POST", { name, repoRoot })).id;
    }
    const primary = await workspace("Primary");
    const other = await workspace("Other");
    const roles: Record<string, string> = {};
    for (const [handle, rolePrompt] of Object.entries({ neon: neonPrompt, astra: astraPrompt, worker: workerPrompt, other: "a" })) {
      const role = await api<RoleProfile>("/roles", 201, "POST", { handle, displayName: handle, rolePrompt, acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", handle, root],
        ...(handle === "worker" && { model: "fixture-engine", effort: "high", routing }) });
      roles[handle] = role.id;
    }
    const profile = (id: string) => `/workspaces/${id}/worker-feedback/${roles.worker}`;
    async function runScene(scenario: Scenario, workspaceId: string, foreignNode?: string, existing?: string) {
      await writeFile(join(root, "scene.json"), JSON.stringify({ scenario, roles, foreignNode } satisfies Scene));
      const id = existing ?? (await api<RoomRecord>(`/workspaces/${workspaceId}/rooms`, 201, "POST", { title: scenario })).id;
      const path = "/rooms/" + id;
      if (!existing) await api(path, 200, "PATCH", { team: { neonRoleId: roles.neon, astraRoleId: roles.astra,
        subagentRoleIds: [roles.worker, roles.neon], maxConcurrency: 3 } });
      await api(path + "/messages", 202, "POST", { text: "Run fixture " + scenario });
      return waitFor(scenario, async () => {
        const room = await api<Snapshot>(path, 200);
        return room.hasActiveJob ? undefined : room;
      });
    }
    const batch = await runScene("batch", primary);
    assert.equal(batch.taskState.organization?.phase, "done", JSON.stringify(batch.events.slice(-4)));
    const forPrimary = () => api<WorkerFeedback>(profile(primary), 200);
    const initial = await forPrimary();
    for (const attempt of initial.attempts) {
      const history = await api<{ entries: Array<{ kind: string; exitCode?: number }> }>(
        `/rooms/${batch.id}/agent-history?scope=task&roleId=${roles.worker}&nodeId=${attempt.nodeId}`, 200);
      assert.deepEqual(history.entries.filter(e => e.kind === "test_result").map(e => e.exitCode),
        attempt.test ? [attempt.test.exitCode] : []);
    }
    assert.equal(initial.experience.note, workerNote);
    assert.equal(initial.experience.source?.roomId, batch.id);
    assert.equal(initial.attempts.length, 4);
    assert.equal(new Set(initial.attempts.map(({ nodeId }) => nodeId)).size, 4);
    const conflicted = initial.attempts.find(attempt => attempt.conflict)!;
    assert.equal(initial.attempts.find(({ reworkOf }) => reworkOf)?.reworkOf, conflicted.nodeId);
    for (const { nodeId, turnId } of initial.attempts) {
      assert(batch.events.some(({ kind, payload }) => kind === "agent_message" &&
        (payload as { instanceId?: string; turnId?: string }).instanceId === nodeId && (payload as { turnId?: string }).turnId === turnId));
    }
    assert.equal((await rpc(await readFile(join(root, "expired-token"), "utf8"), "tools/list", {})).status, 404);
    const failed = await runScene("failed-test", primary);
    assert.equal(failed.status, "paused");
    assert.equal(failed.taskState.finalCommitSha, undefined);
    assert.equal(failed.taskState.organization?.nodes.find(node => node.planItemKey === "fail")?.workerStage, "failed");
    for (const scenario of ["empty", "timeout", "fault"] as const) {
      assert.equal((await runScene(scenario, primary)).status, "paused");
    }
    const sampled = await forPrimary();
    const failedTest = sampled.attempts.find(({ test }) => test?.exitCode === 7)!;
    assert(failedTest.test?.tree && !failedTest.conflict && failedTest.roomId === failed.id);
    const summary = summarizeWorkerAttempts(sampled.attempts);
    assert.deepEqual(summary.outcomes, { completed: 5, failed: 1, empty_reply: 1, timeout: 1, cancelled: 0, unfinished: 0 });
    assert.deepEqual(summary.tests, { passed: 1, failed: 1, unknown: 6 });
    assert.equal(summary.timedAttempts, 8);
    assert(summary.averageDurationMs! > 0);
    assert.deepEqual(await api<WorkerFeedback>(profile(other), 200), { experience: { note: "", revision: 0 }, attempts: [] });
    await api(profile(primary), 409, "PUT", { note: editedNote, expectedRevision: 0 });
    await api(profile(primary), 403, "PUT", { note: editedNote, expectedRevision: 1 }, "https://example.invalid");
    await api(profile(primary), 400, "PUT", { note: "invalid\nnote", expectedRevision: 1 });

    const oldUrl = daemon.url;
    await daemon.close();
    daemon = undefined;
    const store = new Store(join(data, "data.sqlite"));
    try {
      store.putRoomRoleSession({ roomId: batch.id, roleId: roles.astra!, profileVersion: 1, sessionStatus: "idle",
        cwd: batch.taskState.worktreePath, acpSessionId: "legacy-astra-session", updatedAt: Date.now() });
      for (const attempt of sampled.attempts) {
        store.startWorkerAttempt(store.getRoom(attempt.roomId)!, roles.worker!, attempt);
        store.finishWorkerAttempt(attempt.turnId, "failed", 999);
        if (attempt.test) store.recordWorkerTest(attempt.turnId, { ...attempt.test, exitCode: 99 });
      }
      assert.deepEqual(store.workerFeedback(primary, roles.worker!), sampled);
    } finally { store.close(); }
    daemon = await startDaemon(data, 0);
    assert.notEqual(daemon.url, oldUrl);
    const prior = initial.experience.source!.nodeId;
    const repeated = await runScene("repeat", primary, prior, batch.id);
    assert.equal(repeated.taskState.organization?.phase, "done", JSON.stringify(repeated.events.slice(-3)));
    assert.equal(repeated.taskState.worktreePath, batch.taskState.worktreePath);
    await assert.rejects(readFile(join(root, "legacy-load")), { code: "ENOENT" });
    assert.equal((await runScene("isolated", other, prior)).taskState.organization?.phase, "done");
    await browserCheck(daemon.url, primary);
    assert.equal((await forPrimary()).experience.note, "");
    assert.equal((await forPrimary()).experience.revision, 3);
    assert.equal((await runScene("cleared", primary, prior)).taskState.organization?.phase, "done");
    console.log("PASS wave2-worker-feedback: ACP/MCP attribution, SQLite restart, operator HTTP rights and Chrome edit/reset");
  } finally {
    if (previousTimeout === undefined) delete process.env.MYHARNESS_ACP_TURN_TIMEOUT_MS;
    else process.env.MYHARNESS_ACP_TURN_TIMEOUT_MS = previousTimeout;
    try { await daemon?.close(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  }
}

if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
