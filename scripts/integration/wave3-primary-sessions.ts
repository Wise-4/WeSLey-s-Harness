import { auditResult, roster, turnTools } from "./fixtures/engineering.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream, type NewSessionRequest } from "@agentclientprotocol/sdk/unstable";
import type { DeliveryPreview, DiffSourceResult, ManagedWorktree, RoleProfile } from "../../packages/shared/src/index.js";
import type { RoomEvent, RoomRecord } from "../../packages/server/src/storage/store.js";

type Scope = "neon" | "begin" | "astra" | "review" | "accept" | "direct" | "subagent";
type View = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[] };
interface Scene { wave: number; astraId: string; hold?: boolean }
interface Trace { wave: number; role: string; scope: Scope; method: "new" | "load"; id: string; cwd: string; token: string; pid: number }

const execute = promisify(execFile);
const foreignPrompt = "Private Neon instructions for delegation only.";
const tracePath = (root: string) => join(root, "acp.jsonl");

async function until<T>(description: string, read: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + 120_000;
  for (;;) {
    const result = await read();
    if (result !== undefined) return result;
    assert(Date.now() < end, description);
    await delay(30);
  }
}

function rpc(url: string, method: string, params: unknown = {}) {
  return fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(5000) });
}

async function fixture(root: string, role: string) {
  let cwd = "";
  let url = "";
  let sessionId = "";
  let method: Trace["method"] = "new";
  let mode = "edit";
  const setup = (params: Pick<NewSessionRequest, "cwd" | "mcpServers">) => {
    cwd = params.cwd;
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    url = server.url;
    return { modes: { currentModeId: mode, availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
  };
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    method = "new";
    sessionId = randomUUID();
    return { sessionId, ...setup(params) };
  }).onRequest(methods.agent.session.load, async ({ params }) => {
    const history = await readFile(tracePath(root), "utf8");
    assert(history.split("\n").filter(Boolean).map(line => JSON.parse(line) as Trace).some(trace =>
      trace.id === params.sessionId && trace.role === role && trace.cwd === params.cwd), "Load must use the original ACP identity and cwd");
    method = "load";
    sessionId = params.sessionId;
    return setup(params);
  }).onRequest(methods.agent.session.setMode, ({ params }) => {
    mode = params.modeId;
    return {};
  }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    assert.equal(params.sessionId, sessionId);
    const prompt = params.prompt.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    const { tier } = JSON.parse(/<pinned_task_state>\n(.+)\n/u.exec(prompt)![1]!) as { tier: Scope };
    const { tools, call } = await turnTools(url);
    const scope: Scope = tools.includes("begin_engineering") ? "begin" : tools.includes("submit_audit") ? "review"
      : tools.includes("accept_result") ? "accept" : role === "neon" && tier === "direct" ? "neon" : tier;
    const { wave, astraId, hold } = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
    const trace: Trace = { wave, role, scope, method, id: sessionId, cwd, token: url, pid: process.pid };
    await appendFile(tracePath(root), JSON.stringify(trace) + "\n");
    if (hold && (scope === "begin" || scope === "direct" && role === "astra" || scope === "neon")) {
      await until("fixture hold expired", () => readFile(join(root, `release-${scope}`), "utf8").catch(() => undefined));
    }
    if (scope === "begin") {
      await call("begin_engineering", { acceptance: [`Deliver wave ${wave}`], reviewerRoleId: roster(prompt).neonRoleId });
    } else if (scope === "accept") {
      await call("accept_result", { summary: `Wave ${wave} accepted` });
    } else if (scope === "astra") {
      assert(!prompt.includes(foreignPrompt), "Astra must keep its restricted routing context");
      if (wave === 1 && !prompt.includes("Worker batch ")) {
        await call("assign_workers", { tasks: ["left", "right"].map(task => ({
          roleId: astraId, task: `Prepare ${task} worker file`, planItemKey: task, writeScope: [task + ".txt"], rationale: "Own " + task,
        })) });
      } else {
        const name = `wave${wave}.txt`;
        await writeFile(join(cwd, name), `wave ${wave}`);
        await call("report", { summary: `Wave ${wave} implemented`,
          test: { command: process.execPath, args: ["--input-type=module", "-e",
            `import { existsSync } from "node:fs"; if (!existsSync(${JSON.stringify(name)})) process.exit(1);`] } });
      }
    } else if (scope === "subagent") {
      const side = /Prepare (left|right) worker file\n\n\{"planItemKey":/u.exec(prompt)![1]!;
      await writeFile(join(cwd, `${side}.txt`), `${side} worker`);
    } else if (scope === "review") {
      assert((await readFile(join(cwd, `wave${wave}.txt`), "utf8")).includes(`wave ${wave}`));
      assert(!tools.includes("assign_workers") && !tools.includes("accept_result"));
      await call("submit_audit", auditResult(prompt, `Wave ${wave} verified`));
    } else if (scope === "neon") {
      if (wave <= 2) assert.equal(mode, "readonly");
      else assert.equal(mode, "edit");
      if (prompt.includes("Parallel explanation")) {
        const { outcome } = await client.request(methods.client.session.requestPermission, { sessionId, toolCall: {
          toolCallId: "neon-write", title: "Edit verified file", kind: "edit", locations: [{ path: join(cwd, `wave${wave}.txt`) }],
        }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
        assert.deepEqual(outcome, { outcome: "selected", optionId: "deny" });
      }
    }
    await client.notify(methods.client.session.update, { sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${role} ${scope} wave ${wave}` } },
    });
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function resetFromBrowser(url: string, workspaceId: string, roomId: string, roleId: string) {
  const webPackage = new URL("../../packages/web/", import.meta.url);
  const { launchTestBrowser } = await import("./fixtures/test-browser.js");
  const { preview } = await import(createRequire(new URL("package.json", webPackage)).resolve("vite"));
  const previousPort = process.env.MYHARNESS_PORT;
  process.env.MYHARNESS_PORT = new URL(url).port;
  const web = await preview({ root: fileURLToPath(webPackage), preview: { host: "127.0.0.1", port: 0 } }).finally(() => {
    if (previousPort === undefined) delete process.env.MYHARNESS_PORT;
    else process.env.MYHARNESS_PORT = previousPort;
  });
  try {
    const browser = await launchTestBrowser();
    try {
      const page = await browser.newPage();
      await page.goto(web.resolvedUrls!.local[0]! + "?" + new URLSearchParams({ workspace: workspaceId, room: roomId }));
      await page.getByText("Primary session lifecycle", { exact: true }).first().waitFor();
      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("combobox").fill("重置会话 astra");
      await page.getByRole("option", { name: /设置 @astra 的会话/u }).click();
      const dialog = page.getByRole("dialog", { name: "@astra 的会话设置" });
      await dialog.getByText("重置角色会话", { exact: true }).click();
      const receipt = page.waitForResponse((response) => response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith(`/roles/${roleId}/reset-session`));
      await dialog.getByRole("button", { name: "确认重置会话" }).click();
      assert.equal((await receipt).status(), 200);
      await dialog.waitFor({ state: "hidden" });
    } finally {
      await browser.close();
    }
  } finally {
    await web.httpServer[Symbol.asyncDispose]();
  }
}

async function verify() {
  const [{ startDaemon }, { Store }] = await Promise.all([
    import("../../packages/server/src/index.js"),
    import("../../packages/server/src/storage/store.js"),
  ]);
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-primary-sessions-")));
  const data = join(root, "state");
  const repo = join(root, "repo");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const git = async (cwd: string, ...args: string[]) => (await execute("git", args, { cwd, windowsHide: true })).stdout.trim();
  const putScene = (scene: Scene) => writeFile(join(root, "scene.json"), JSON.stringify(scene));
  const traces = async (): Promise<Trace[]> => (await readFile(tracePath(root), "utf8").catch(() => ""))
    .trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Trace);
  try {
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main", "--template=");
    await git(repo, "config", "user.name", "Harness");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, ".gitignore"), "build.cache\ncollision.cache\nsecret.env\n");
    await writeFile(join(repo, "secret.env"), "LOCAL_TEST_VALUE=1\n");
    await writeFile(join(repo, "baseline.txt"), "Original base");
    await git(repo, "add", "--all");
    await git(repo, "commit", "-m", "Fixture baseline");
    daemon = await startDaemon(data, 0);
    async function api<T>(path: string, expected = 200, method = "GET", body?: unknown): Promise<T> {
      const response = await fetch(daemon!.url + "/api" + path, { method, headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(12_000) });
      const text = await response.text();
      assert.equal(response.status, expected, `${method} ${path}: ${text}`);
      return JSON.parse(text) as T;
    }
    const workspace = await api<{ id: string }>("/workspaces", 201, "POST", { name: "Primary sessions", repoRoot: repo });
    const workspacePath = `/workspaces/${workspace.id}`;
    await api(workspacePath, 200, "PATCH", { symlinkFiles: ["secret.env"] });
    const createRole = (handle: string) => api<RoleProfile>("/roles", 201, "POST", {
      handle, displayName: handle, rolePrompt: handle === "neon" ? foreignPrompt : "Astra fixture.",
      acpCommand: process.execPath, acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", root, handle],
    });
    const neon = await createRole("neon");
    const astra = await createRole("astra");
    const room = await api<RoomRecord>(workspacePath + "/rooms", 201, "POST", { title: "Primary session lifecycle" });
    const path = `/rooms/${room.id}`;
    await api(path, 200, "PATCH", { team: { neonRoleId: neon.id, astraRoleId: astra.id, subagentRoleIds: [], maxConcurrency: 6 } });
    const sessions = (roleId: string) => {
      const db = new Store(join(data, "data.sqlite"));
      try { return db.sessions.getRoomRoleSession(room.id, roleId); }
      finally { db.close(); }
    };
    const dialogueSessions = (roleId: string) => {
      const db = new Store(join(data, "data.sqlite"));
      try { return db.sessions.getDialogueSession(room.id, roleId); }
      finally { db.close(); }
    };
    const send = (text: string, extra: object = {}) => api<RoomEvent>(path + "/messages", 202, "POST",
      { text, ...(!text.startsWith("@") && { mode: "work" }), ...extra });
    const view = () => api<View>(path + "?diff=0");
    const settle = () => until("room did not settle", async () => {
      const room = await view();
      return room.hasActiveJob ? undefined : room;
    });
    async function delivered() {
      const preview = await api<DeliveryPreview>(path + "/delivery/preflight");
      await api(path + "/delivery/merge", 200, "POST", { expectedDefaultHead: preview.defaultHead, expectedTaskHead: preview.taskHead });
    }
    const observe = (scope: Scope) => until(`missing ${scope} trace`, async () => (await traces()).find(trace => trace.scope === scope));
    async function expectPaused(reason: RegExp) {
      const room = await settle();
      assert.equal(room.status, "paused", JSON.stringify(room.events.slice(-4)));
      assert.match(room.taskState.pauseReason!, reason);
    }

    await putScene({ wave: 1, astraId: astra.id, hold: true });
    await send("Start wave one");
    const firstBegin = await observe("begin");
    await send("@astra Parallel direct chat");
    const side = await observe("direct");
    await send("@neon 只读 Parallel explanation", { mode: "consult" });
    const firstNeon = await observe("neon");
    await writeFile(join(root, "release-begin"), "");
    await writeFile(join(root, "release-direct"), "");
    await writeFile(join(root, "release-neon"), "");
    const first = await until("wave one did not finish", async () => {
      const current = await view();
      if (current.status === "paused" || current.status === "needs_check") throw new Error(JSON.stringify(current.events.slice(-4)));
      return current.taskState.organization?.phase === "done" ? current : undefined;
    }).catch(async (error: unknown) => {
      const current = await view();
      const activity = (await traces()).map(({ role, scope, method }) => ({ role, scope, method }));
      throw new Error(JSON.stringify({ status: current.status, org: current.taskState.organization, activity }), { cause: error });
    });
    const cwd = first.taskState.worktreePath!;
    assert.equal(cwd, join(data, "worktrees", room.id));
    assert.equal(firstBegin.role, "astra");
    assert.equal(firstBegin.method, "new");
    const firstAstra = await observe("astra");
    const firstReview = await observe("review");
    assert.equal(dialogueSessions(neon.id)?.acpSessionId, firstNeon.id);
    assert.equal(sessions(astra.id)?.acpSessionId, firstAstra.id);
    assert.equal(sessions(astra.id)?.routingContext, "astra-routing-v1");
    assert.notEqual(firstReview.id, firstNeon.id);
    assert.notEqual(firstReview.cwd, cwd);
    assert.notEqual(firstReview.cwd, repo);
    assert.equal(firstReview.method, "new");
    const workers = (await traces()).filter(({ scope }) => scope === "subagent");
    assert.equal(workers.length, 2);
    assert.equal(new Set([firstAstra, side, ...workers].map(trace => trace.id)).size, 4);
    assert(workers.every(trace => trace.role === "astra" && trace.method === "new" && trace.cwd !== cwd));
    await settle();
    assert.equal(sessions(astra.id)?.acpSessionId, firstAstra.id, "A finishing side chat must not replace the writer's session");
    const oldCheckpoint = first.events.find(event => event.kind === "checkpoint.created");
    const oldVerification = first.events.find(event => event.kind === "test_result");
    assert(oldCheckpoint && oldVerification);
    await api(path + "/task/reset", 409, "POST"); // Audited commits still need delivery.
    await delivered();
    await writeFile(join(cwd, "staged.txt"), "Operator staging");
    await git(cwd, "add", "staged.txt");
    await api(path + "/task/reset", 409, "POST");
    assert.equal(await git(cwd, "show", ":staged.txt"), "Operator staging");
    await git(cwd, "restore", "--staged", "staged.txt");
    await rm(join(cwd, "staged.txt"));
    await writeFile(join(cwd, "build.cache"), "Keep build cache");
    await api(path + "/task/reset", 200, "POST");
    await send("@neon 只读 审阅上一轮结论");
    await settle();
    const refresh = (await traces()).findLast(trace => trace.scope === "neon");
    assert(refresh);
    assert.equal(refresh.method, "new");
    assert.notEqual(refresh.id, firstNeon.id);
    assert.equal(dialogueSessions(neon.id)?.acpSessionId, refresh.id);
    await writeFile(join(repo, "secret.env"), "LOCAL_TEST_VALUE=2\n");
    await writeFile(join(repo, "baseline.txt"), "Updated base");
    await writeFile(join(repo, "collision.cache"), "Now tracked in the next baseline");
    await git(repo, "add", "-f", "collision.cache");
    await git(repo, "commit", "-am", "Advance registered baseline");
    const newBase = await git(repo, "rev-parse", "HEAD");
    const oldHead = first.taskState.finalCommitSha!;
    const oldId = first.taskState.taskBranch!.slice("feat/myharness-".length);
    await daemon.close();
    daemon = await startDaemon(data, 0);

    await putScene({ wave: 2, astraId: astra.id });
    await git(cwd, "switch", "-c", "fixture-unmanaged");
    await send("@neon 只读 Keep the primary session");
    await settle();
    await send("Start wave two");
    await expectPaused(/Cannot verify ownership/u);
    assert.equal(await git(cwd, "branch", "--show-current"), "fixture-unmanaged");
    assert.equal(await git(cwd, "rev-parse", "HEAD"), oldHead);
    await git(cwd, "switch", first.taskState.taskBranch!);
    await writeFile(join(cwd, "delayed.txt"), "Staged after task reset");
    await git(cwd, "add", "delayed.txt");
    await api(path + "/resume", 202, "POST");
    await expectPaused(/undelivered changes/u);
    assert.equal(await git(cwd, "show", ":delayed.txt"), "Staged after task reset");
    await git(cwd, "commit", "-m", "Undelivered operator commit");
    const manualHead = await git(cwd, "rev-parse", "HEAD");
    await api(path + "/resume", 202, "POST");
    await expectPaused(/undelivered commits/u);
    assert.equal(await git(cwd, "rev-parse", "HEAD"), manualHead);
    await git(cwd, "reset", "--keep", oldHead);
    const conflictTree = join(root, "conflict");
    await git(repo, "worktree", "add", "-b", "fixture-conflict", "--", conflictTree, first.taskState.baseCommitSha!);
    await writeFile(join(conflictTree, "wave1.txt"), "Conflicting fixture");
    await git(conflictTree, "add", "wave1.txt");
    await git(conflictTree, "commit", "-m", "Create Git conflict");
    const conflictHead = await git(conflictTree, "rev-parse", "HEAD");
    await assert.rejects(git(cwd, "merge", "--no-commit", "fixture-conflict"), { code: 1 });
    const mergingIndex = await git(cwd, "ls-files", "--unmerged");
    assert(mergingIndex.includes("wave1.txt"));
    await api(path + "/resume", 202, "POST");
    await expectPaused(/Git operation is in progress/u);
    assert.equal(await git(cwd, "ls-files", "--unmerged"), mergingIndex);
    assert.equal(await git(cwd, "rev-parse", "MERGE_HEAD"), conflictHead);
    await git(cwd, "merge", "--abort");
    await writeFile(join(cwd, "collision.cache"), "Keep local ignored data");
    await api(path + "/resume", 202, "POST");
    await expectPaused(/refused to switch/u);
    assert.equal(await git(cwd, "branch", "--show-current"), first.taskState.taskBranch);
    assert.equal(await readFile(join(cwd, "collision.cache"), "utf8"), "Keep local ignored data");
    await rm(join(cwd, "collision.cache"));
    await api(path + "/resume", 202, "POST");
    const second = await settle();
    assert.equal(second.taskState.organization?.phase, "done", JSON.stringify(second.events.slice(-5)));
    assert.equal(second.taskState.worktreePath, cwd);
    assert.equal(second.taskState.baseCommitSha, newBase);
    assert.notEqual(second.taskState.taskBranch, first.taskState.taskBranch);
    assert.equal(await git(repo, "rev-parse", first.taskState.taskBranch!), oldHead);
    assert.equal(await readFile(join(cwd, "build.cache"), "utf8"), "Keep build cache");
    assert.equal(await readFile(join(cwd, "secret.env"), "utf8"), "LOCAL_TEST_VALUE=2\n");
    assert.deepEqual((await api<DiffSourceResult>(path + "/diffs?source=task")).files, ["wave2.txt"]);
    assert.deepEqual((await api<DiffSourceResult>(path + `/agent-history/${oldVerification.id}/diff`)).files,
      ["left.txt", "right.txt", "wave1.txt"]);
    await api(path + `/checkpoints/${oldCheckpoint.id}/restore`, 404, "POST");
    await api(workspacePath + "/worktrees/" + oldId, 404, "DELETE", { expectedHead: oldHead });
    const [currentTree] = await api<ManagedWorktree[]>(workspacePath + "/worktrees");
    assert.equal(currentTree?.path, cwd);
    assert.equal(currentTree?.id, second.taskState.taskBranch!.slice("feat/myharness-".length));

    const secondWave = (await traces()).filter(trace => trace.wave === 2);
    assert.deepEqual(secondWave.map(trace => trace.scope), ["neon", "begin", "astra", "review", "accept"]);
    const secondTraces = secondWave.filter(({ scope }) => ["neon", "astra", "review"].includes(scope));
    assert.deepEqual(secondTraces.map(({ scope, method, id }) => [scope, method, id]), [
      ["neon", "load", refresh.id], ["astra", "load", firstAstra.id], ["review", "new", secondTraces[2]!.id],
    ]);
    assert.notEqual(secondTraces[0]!.pid, refresh.pid);
    assert.notEqual(secondTraces[1]!.pid, firstAstra.pid);
    assert.notEqual(secondTraces[2]!.id, firstReview.id);
    assert.equal(dialogueSessions(neon.id)?.acpSessionId, refresh.id);
    assert.equal(sessions(astra.id)?.acpSessionId, firstAstra.id);
    assert.equal((await rpc(firstAstra.token, "tools/list").catch(() => undefined))?.ok ?? false, false);
    assert.equal((await rpc(secondTraces[1]!.token, "tools/list")).status, 404);
    assert.equal((await rpc(secondTraces[2]!.token, "tools/list")).status, 404);
    console.log("PASS two waves with a cold daemon restart, ACP IDs, parallel instances, transient review, retained files, and Git rollover guards");

    await resetFromBrowser(daemon.url, workspace.id, room.id, astra.id);
    assert.equal(sessions(astra.id)?.acpSessionId, undefined);
    assert.equal(sessions(astra.id)?.lastSeenEventId, undefined);
    assert.equal(sessions(astra.id)?.routingContext, undefined);
    assert.equal((await view()).taskState.finalCommitSha, second.taskState.finalCommitSha);
    await api(path + `/roles/${neon.id}/reset-session`, 200, "POST");
    assert.equal(dialogueSessions(neon.id)?.acpSessionId, undefined);
    await delivered();
    await api(path + "/task/reset", 200, "POST");
    await putScene({ wave: 3, astraId: astra.id });
    await send("@neon New direct session");
    await settle();
    await send("Start wave three");
    const third = await settle();
    assert.equal(third.taskState.organization?.phase, "done", JSON.stringify(third.events.slice(-5)));
    const thirdTraces = (await traces()).filter(trace => trace.wave === 3);
    assert.deepEqual(thirdTraces.map(trace => trace.scope), ["neon", "begin", "astra", "review", "accept"]);
    const thirdNeon = thirdTraces.find(trace => trace.scope === "neon")!;
    assert.equal(thirdNeon.method, "new");
    assert.notEqual(thirdNeon.id, firstNeon.id);
    assert.notEqual(thirdNeon.id, refresh.id);
    assert.equal(thirdTraces.find(trace => trace.scope === "begin")!.method, "new");
    assert.equal(thirdTraces.find(trace => trace.scope === "review")!.method, "new");
    assert.notEqual(dialogueSessions(neon.id)?.acpSessionId, firstNeon.id);
    assert.notEqual(dialogueSessions(neon.id)?.acpSessionId, refresh.id);
    assert.notEqual(sessions(astra.id)?.acpSessionId, firstAstra.id);
    assert.equal(dialogueSessions(neon.id)?.acpSessionId, thirdTraces.find(trace => trace.scope === "neon")!.id);
    assert.equal(sessions(astra.id)?.acpSessionId, thirdTraces.find(trace => trace.scope === "astra")!.id);
    assert.equal(third.taskState.worktreePath, cwd);
    assert(third.events.some(event => event.kind === "role_session_reset"));
    await delivered();
    // Explicit dirty cleanup archives the retained directory with its task branch still checked out.
    const currentId = third.taskState.taskBranch!.slice("feat/myharness-".length);
    const cleaned = await api<{ archivePath: string }>(workspacePath + `/worktrees/${currentId}`, 200, "DELETE",
      { expectedHead: third.taskState.finalCommitSha, confirmDirty: true });
    assert.equal(await readFile(join(cleaned.archivePath, "build.cache"), "utf8"), "Keep build cache");
    await api(path, 200, "DELETE");
    assert.equal(await git(cleaned.archivePath, "branch", "--show-current"), third.taskState.taskBranch);
    assert.equal(await git(repo, "branch", "--list", first.taskState.taskBranch!), "");
    console.log("PASS production Chromium reset, new ACP IDs, stale cleanup and archival ownership");

    const legacyRoom = await api<RoomRecord>(workspacePath + "/rooms", 201, "POST", { title: "Legacy epoch worktree" });
    const legacyRoomPath = `/rooms/${legacyRoom.id}`;
    legacyRoom.taskState.team = { ...legacyRoom.taskState.team!, neonRoleId: neon.id };
    const legacyId = `${legacyRoom.id}-1`;
    const legacyCwd = join(data, "worktrees", legacyId);
    const legacyBranch = `feat/myharness-${legacyId}`;
    const legacyBase = await git(repo, "rev-parse", "HEAD");
    await git(repo, "worktree", "add", "-b", legacyBranch, "--", legacyCwd, legacyBase);
    const oldStore = new Store(join(data, "data.sqlite"));
    try {
      oldStore.rooms.updateRoom({ ...legacyRoom, taskState: { ...legacyRoom.taskState, mandateEpoch: 1, taskBranch: legacyBranch,
        baseCommitSha: legacyBase, worktreePath: legacyCwd } });
    } finally {
      oldStore.close();
    }
    const list = workspacePath + "/worktrees";
    assert((await api<ManagedWorktree[]>(list)).some(tree => tree.id === legacyId && tree.path === legacyCwd));
    await putScene({ wave: 4, astraId: astra.id });
    const runLegacyRoom = async (text: string) => {
      await api(legacyRoomPath + "/messages", 202, "POST", { text, mode: "work" });
      const view = await until("legacy room did not settle", async () => {
        const view = await api<View>(legacyRoomPath + "?diff=0");
        return view.hasActiveJob ? undefined : view;
      });
      assert.equal(view.taskState.organization?.phase, "done", JSON.stringify(view.events.slice(-5)));
      return view;
    };
    const legacy = await runLegacyRoom("Finish the bound legacy task");
    assert.equal(legacy.taskState.worktreePath, legacyCwd);
    assert.equal(legacy.taskState.taskBranch, legacyBranch);
    await api(legacyRoomPath + "/task/reset", 200, "POST");
    await putScene({ wave: 5, astraId: astra.id });
    const migrated = await runLegacyRoom("Use the stable directory for the next task");
    assert.equal(migrated.taskState.worktreePath, join(data, "worktrees", legacyRoom.id));
    assert.equal(await git(legacyCwd, "rev-parse", "HEAD"), legacy.taskState.finalCommitSha);
    assert.equal(await readFile(join(legacyCwd, "wave4.txt"), "utf8"), "wave 4");
    const legacyAstra = (await traces()).filter(trace => trace.scope === "astra" && trace.wave >= 4);
    assert.deepEqual(legacyAstra.map(({ method, cwd }) => [method, cwd]), [["new", legacyCwd], ["new", migrated.taskState.worktreePath]]);
    await api(list + "/" + legacyId, 200, "DELETE", { expectedHead: legacy.taskState.finalCommitSha });
    assert.equal(await git(repo, "rev-parse", legacyBranch), legacy.taskState.finalCommitSha);
    assert.equal(await readFile(join(migrated.taskState.worktreePath!, "wave5.txt"), "utf8"), "wave 5");
    console.log("PASS retained legacy task path, separate migration and addressable legacy cleanup");

    const migratedPreview = await api<DeliveryPreview>(legacyRoomPath + "/delivery/preflight");
    await api(legacyRoomPath + "/delivery/merge", 200, "POST",
      { expectedDefaultHead: migratedPreview.defaultHead, expectedTaskHead: migratedPreview.taskHead });
    await api(legacyRoomPath + "/task/reset", 200, "POST");
    await api(workspacePath, 200, "PATCH", { symlinkFiles: [] });
    await putScene({ wave: 6, astraId: astra.id });
    await api(legacyRoomPath + "/messages", 202, "POST", { text: "Change the protected workspace setup", mode: "work" });
    const paused = await until("room did not pause on new protected settings", async () => {
      const view = await api<View>(legacyRoomPath + "?diff=0");
      return view.hasActiveJob ? undefined : view;
    });
    assert.equal(paused.status, "paused");
    assert.match(paused.taskState.pauseReason!, /Protected workspace settings changed/u);
    const retained = (await api<ManagedWorktree[]>(list)).find(tree => tree.path === migrated.taskState.worktreePath);
    assert(retained?.canClean);
    await api(list + "/" + retained.id, 200, "DELETE", { expectedHead: retained.head });
    await api(legacyRoomPath + "/resume", 202, "POST");
    const reinitialized = await until("room did not finish with new protected settings", async () => {
      const view = await api<View>(legacyRoomPath + "?diff=0");
      return view.hasActiveJob ? undefined : view;
    });
    assert.equal(reinitialized.taskState.organization?.phase, "done", JSON.stringify(reinitialized.events.slice(-5)));
    assert.equal(reinitialized.taskState.worktreePath, migrated.taskState.worktreePath);
    assert.equal((await traces()).find(trace => trace.wave === 6 && trace.scope === "astra")?.id, legacyAstra[1]!.id);
    console.log("PASS protected settings changes can be cleared explicitly and the task resumes with the same ACP session");
  } finally {
    try { await daemon?.close(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  }
}

if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
