import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { CommandSpec, RoleProfile, TaskState } from "../../packages/shared/src/index.js";
import { processIdMayBeActive, ProcessSupervisor } from "../../packages/server/src/process/process-supervisor.js";
import type { RoomEvent, RoomRecord } from "../../packages/server/src/storage/store.js";

const script = fileURLToPath(import.meta.url);
const tsx = import.meta.resolve("tsx");
const exec = promisify(execFile);
const workerCorrection = "保留已有文件。\n第二行要求：将未完成产出的内容写成 corrected。";
const verificationCorrection = "Replace the long-running verification and write verified-first.";
const reviewCorrection = "After rechecking the first correction, write verified-final before approval.";
const discussionCorrection = "Keep the previous delivery and continue the discussion.";
const smallCorrection = "Retain the small worker output and update it to verified-small.";
const smallEditingCorrection = "Keep the small worker's partial edit and write verified-small-editing.";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE/0AAAAASUVORK5CYII=";
const decision = { question: "Choose output", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] };

interface View extends RoomRecord {
  events: RoomEvent[];
  hasActiveJob: boolean;
  queue: Array<{ id: string; text: string }>;
  liveTurns: Array<{ turnId: string; roleId: string; text: string }>;
}

async function control(root: string, name: string) {
  return await readFile(join(root, name), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

async function until<T>(label: string, poll: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const result = await poll();
    if (result) return result;
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await delay(30);
  }
}

async function peer(role: string, root: string) {
  let endpoint = "";
  let cwd = "";
  let mode = "";
  const sessionId = randomUUID();
  const hold = () => new Promise<never>(() => setInterval(() => undefined, 1000));
  const waitForRelease = async (name: string) => {
    while (!await control(root, name)) await delay(30);
  };
  const check = (name: string): CommandSpec => ({ command: process.execPath, args: ["check.mjs", root, name] });
  const rpc = async (method: string, params: unknown) => {
    const response = await fetch(endpoint, { method: "POST", signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { error?: object; result?: { isError?: boolean; tools?: Array<{ name: string }> } };
    assert(body.result && !body.result.isError && !body.error, JSON.stringify(body));
    return body.result;
  };
  const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      const server = params.mcpServers[0];
      assert(server && "url" in server);
      endpoint = server.url;
      cwd = params.cwd;
      return { sessionId, modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }, { id: "readonly", name: "Read only" }] } };
    })
    .onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const prompt = params.prompt.flatMap((part) => part.type === "text" ? [part.text] : []).join("").split("</room_delta>").at(-1)!;
      const tools = (await rpc("tools/list", {})).tools!.map(({ name }) => name);
      const scenario = await control(root, "scenario");
      const marker = (name: string, content: unknown) => writeFile(join(root, name), JSON.stringify(content));
      const output = (text: string) => client.notify(methods.client.session.update, { sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
      if (role === "side" || role === "queued-side") {
        assert(!prompt.includes(workerCorrection));
        if (prompt.includes("Queue direct")) {
          await appendFile(join(root, "queue-calls"), "Queue direct\n");
          await output("Queued direct conversation completed.");
          return { stopReason: "end_turn" };
        }
        await output("Side conversation remains live. ");
        await marker("side", { pid: process.pid, endpoint });
        await waitForRelease("release-side");
        await rpc("tools/list", {});
        await output("Side conversation completed.");
        return { stopReason: "end_turn" };
      }
      if (tools.includes("assign_astra")) {
        if (prompt.includes("Start decision")) await call("escalate_functional", decision);
        else if (prompt.includes("Start follow-up discussion")) {
          if (!prompt.includes(discussionCorrection)) {
            await marker("discussion", { pid: process.pid, endpoint });
            return hold();
          }
        } else if (prompt.includes("Start steering small editing")) {
          await call("assign_small", { roleId: await control(root, "worker-id"), task: "Write the retained small change", test: check("small-editing") });
        } else if (prompt.includes("Start steering small")) {
          await call("assign_small", { roleId: await control(root, "worker-id"), task: "Write the small change", test: check("small-obsolete") });
        } else if (prompt.includes("Start steering")) {
          await call("assign_astra", { background: "Steering acceptance", goal: scenario, constraints: ["Only edit the worktree"], preferences: "" });
        } else {
          const queued = /Queue (first|second)/u.exec(prompt)?.[0];
          assert(queued && !prompt.includes(workerCorrection), prompt);
          await appendFile(join(root, "queue-calls"), queued + "\n");
        }
      } else if (tools.includes("assign_workers")) {
        if (scenario === "workers") {
          if (prompt.includes(workerCorrection)) {
            assert(prompt.includes("Reuse completed outputs"));
            await call("report", { summary: "Worker outputs checked", test: check("workers") });
          } else {
            const worker = await control(root, "worker-id");
            await call("assign_workers", { tasks: ["done", "partial", "waiting"].map((name) => ({ roleId: worker, task: "Write " + name })) });
          }
        } else if (scenario === "small") {
          assert(prompt.includes(smallCorrection));
          assert.equal(await readFile(join(cwd, "result.txt"), "utf8"), "small worker output");
          await writeFile(join(cwd, "result.txt"), "verified-small");
          await call("report", { summary: "Retained small output and applied the correction", test: check("small") });
        } else {
          const first = prompt.includes(verificationCorrection);
          const latest = prompt.includes(reviewCorrection);
          if (latest) {
            assert(first && prompt.indexOf(verificationCorrection) < prompt.indexOf(reviewCorrection));
            // Both the aborted and the recovered prompt must retain both corrections.
            await marker("current-prompt", { cwd, pid: process.pid, endpoint });
            await waitForRelease("release-current");
          }
          await writeFile(join(cwd, "result.txt"), latest ? "verified-final" : first ? "verified-first" : "obsolete");
          await call("report", { summary: "Reviewed revision", test: check(first && !latest ? "first" : "obsolete") });
        }
      } else if (tools.includes("review")) {
        assert.equal(mode, "readonly");
        assert(prompt.includes("exit=0") && prompt.includes("diff --git"), prompt);
        if (scenario === "checks" && !prompt.includes(reviewCorrection)) {
          assert(prompt.includes(verificationCorrection));
          await call("review", { verdict: "approve", summary: "Obsolete approval" });
          await marker("obsolete-review", { cwd, pid: process.pid, endpoint });
          return hold();
        }
        await call("review", { verdict: "approve", summary: "Current approval" });
      } else {
        assert.equal(role, "worker");
        if (scenario === "small") {
          assert(prompt.includes("Write the small change") && !prompt.includes(smallCorrection));
          await appendFile(join(root, "small-worker-calls"), "small\n");
          await writeFile(join(cwd, "result.txt"), "small worker output");
          await output("Finished small worker");
          return { stopReason: "end_turn" };
        }
        if (scenario === "small-editing") {
          assert(prompt.includes("Write the retained small change"));
          if (!prompt.includes(smallEditingCorrection)) {
            await writeFile(join(cwd, "result.txt"), "retained small edit");
            await marker("small-editing", { pid: process.pid, endpoint, cwd });
            return hold();
          }
          assert(prompt.includes("retained worktree"));
          assert.equal(await readFile(join(cwd, "result.txt"), "utf8"), "retained small edit");
          await writeFile(join(cwd, "result.txt"), "verified-small-editing");
          await output("Finished corrected small worker");
          return { stopReason: "end_turn" };
        }
        const file = /Write (done|partial|waiting)/u.exec(prompt)?.[1];
        assert(file, prompt);
        const corrected = prompt.includes(workerCorrection);
        assert.equal(await readFile(join(cwd, ".local-env"), "utf8"), "fixture only");
        await appendFile(join(root, "worker-calls"), JSON.stringify({ file, cwd, corrected }) + "\n");
        if (file === "partial" && !corrected) {
          await writeFile(join(cwd, "partial.txt"), "partial before correction");
          await marker("partial", { pid: process.pid, endpoint, cwd });
          return hold();
        }
        if (file === "partial") {
          assert(prompt.includes("retained worktree"));
          assert.equal(await readFile(join(cwd, "partial.txt"), "utf8"), "partial before correction");
        }
        if (file !== "done") {
          assert(corrected && prompt.includes('"path":"check.mjs"'));
          assert(params.prompt.some((part) => part.type === "image" && part.data === png));
        }
        await writeFile(join(cwd, file + ".txt"), file === "done" ? "keep original" : "corrected");
      }
      await output("Finished " + role);
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function browserSends(daemonUrl: string, room: View) {
  const { launchTestBrowser } = await import("./fixtures/test-browser.js");
  const { preview } = await import(createRequire(new URL("../../packages/web/package.json", import.meta.url)).resolve("vite"));
  const server = await preview({
    root: fileURLToPath(new URL("../../packages/web", import.meta.url)), configFile: false,
    preview: { host: "127.0.0.1", port: 0, proxy: {
      "/api": { target: daemonUrl, changeOrigin: true, bypass: (request: import("node:http").IncomingMessage) => {
        if (request.headers.origin) request.headers.origin = daemonUrl;
      } },
      "/ws": { target: daemonUrl, changeOrigin: true, ws: true, rewriteWsOrigin: true },
    } },
  });
  try {
    const browser = await launchTestBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 820 } });
      page.setDefaultTimeout(8000);
      const url = new URL(server.resolvedUrls.local[0]);
      url.searchParams.set("workspace", room.workspaceId);
      url.searchParams.set("room", room.id);
      await page.goto(url.href);
      const editor = page.getByRole("textbox", { name: "发消息" });
      await editor.fill("@side hello");
      const steer = page.getByRole("button", { name: "立即纠偏" });
      assert.equal(await steer.count(), 0);
      await editor.fill("Queue first");
      const queue = page.getByRole("button", { name: "排在当前轮后" });
      const [a, b] = await Promise.all([steer.boundingBox(), queue.boundingBox()]);
      assert(a && b && a.x + a.width <= b.x && b.x + b.width <= 390);
      const sent = () => page.waitForResponse((response) => response.url().endsWith("/messages") && response.request().method() === "POST");
      const queued = sent();
      await queue.click();
      const queuedResponse = await queued;
      assert.equal(queuedResponse.status(), 202, await queuedResponse.text());
      assert.deepEqual(queuedResponse.request().postDataJSON(), { text: "Queue first", mode: "queue" });
      await page.getByRole("region", { name: "消息队列" }).getByText("Queue first").waitFor();
      const file = page.locator("input[type=file]");
      await file.setInputFiles({ name: "correction.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
      await editor.fill(workerCorrection);
      // Attach the tracked file through the same draft store used by the @ picker.
      await editor.press("End");
      await editor.press("Shift+Enter");
      await editor.pressSequentially("@check");
      await page.getByRole("option", { name: /check\.mjs/ }).first().click();
      await editor.fill(workerCorrection);
      const steered = sent();
      await steer.click();
      const response = await steered;
      assert.equal(response.status(), 202, await response.text());
      const sentInput = response.request().postDataJSON();
      assert.equal(sentInput.mode, "steer");
      assert.equal(sentInput.expectedEpoch, room.taskState.mandateEpoch);
      assert.equal(sentInput.text, workerCorrection);
      assert.equal(sentInput.attachments[0].data, png);
      assert.equal(sentInput.fileReferences[0].path, "check.mjs");
      return await response.json() as RoomEvent;
    } finally { await browser.close(); }
  } finally { await server.close(); }
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-steering-")));
  const repo = join(root, "repo");
  const data = join(root, "state");
  let daemon: ProcessSupervisor | undefined;
  let url = "";
  let stderr = "";
  const git = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd, windowsHide: true })).stdout.trim();
  const org = (room: View) => room.taskState.organization!;
  const workers = (room: View) => org(room).nodes.filter(({ tier }) => tier === "subagent");
  const turn = async (name: string, room: View) => {
    const content = await until(name, async () => {
      const value = await control(root, name);
      if (value) return value;
      const current = await get(room);
      assert(!["idle", "paused", "needs_check"].includes(current.status), JSON.stringify(current));
    }).catch(async error => {
      throw new Error(`${name}: ${JSON.stringify(await get(room))}`, { cause: error });
    });
    return JSON.parse(content) as { pid: number; endpoint: string; cwd: string };
  };
  function sqlite<T>(read: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(data, "data.sqlite"));
    try { return read(db); }
    finally { db.close(); }
  }
  async function start() {
    daemon = new ProcessSupervisor(process.execPath, ["--import", tsx, script, "--daemon", data]);
    let stdout = "";
    stderr = "";
    daemon.child.stdout.on("data", chunk => { stdout += String(chunk); });
    daemon.child.stderr.on("data", chunk => { stderr += String(chunk); });
    url = await until("daemon", () => {
      assert.equal(daemon!.child.exitCode, null, stderr);
      return /steering daemon (http:\/\/127\.0\.0\.1:\d+)/u.exec(stdout)?.[1];
    });
  }
  async function stop(crash = false) {
    if (crash) await daemon!.terminate();
    else daemon!.child.stdin.end();
    const result = await daemon!.closed;
    daemon = undefined;
    if (crash) assert.notEqual(result.code, 0);
    else assert.equal(result.code, 0, stderr);
  }
  async function request<T>(path: string, expected = 200, body?: unknown, method = body === undefined ? "GET" : "POST") {
    const response = await fetch(url + "/api" + path, { method, signal: AbortSignal.timeout(10_000),
      ...(body !== undefined && { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    });
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${path}: ${text}`);
    return JSON.parse(text) as T;
  }
  const path = (room: View) => "/rooms/" + room.id;
  const get = (room: View) => request<View>(path(room) + "?diff=0");
  const send = <T = RoomEvent>(room: View, text: string, fields: object = {}, status = 202) =>
    request<T>(path(room) + "/messages", status, { text, ...fields });
  const steering = (room: View) => ({ mode: "steer", expectedEpoch: room.taskState.mandateEpoch });
  const obsolete = async (previous: Awaited<ReturnType<typeof turn>>) => {
    const response = await fetch(url + new URL(previous.endpoint).pathname, { method: "POST", signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 404);
    await until("retired PID", () => !processIdMayBeActive(previous.pid));
  };
  const settled = (room: View) => until("settled room", async () => {
    const current = await get(room);
    if (current.hasActiveJob || current.queue.length || current.status === "stopping") return;
    assert.equal(current.status, "idle", JSON.stringify(current.taskState));
    return current;
  });
  try {
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main", "--template=");
    await git(repo, "config", "user.name", "Steering Fixture");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, ".local-env"), "fixture only");
    await writeFile(join(repo, "check.mjs"), [
      'import assert from "node:assert/strict";',
      'import {readFileSync,writeFileSync} from "node:fs";',
      'import {join} from "node:path";',
      'const [root,name] = process.argv.slice(2);',
      'if (name === "obsolete" || name === "small-obsolete") {',
      '  writeFileSync(join(root, name + "-pid"), String(process.pid));',
      '  setInterval(() => {}, 1000);',
      '} else if (name === "workers") {',
      '  for (const [file,value] of Object.entries({done:"keep original",partial:"corrected",waiting:"corrected"}))',
      '    assert.equal(readFileSync(file + ".txt", "utf8"), value);',
      '} else assert.equal(readFileSync("result.txt", "utf8"), "verified-" + name);',
      'console.log("verification " + name);',
    ].join("\n"));
    await git(repo, "add", "check.mjs");
    await git(repo, "commit", "-m", "fixture baseline");
    const base = await git(repo, "rev-parse", "HEAD");
    await start();
    const workspace = await request<{ id: string }>("/workspaces", 201, { name: "Steering fixture", repoRoot: repo });
    await request(`/workspaces/${workspace.id}`, 200, { symlinkFiles: [".local-env"] }, "PATCH");
    const roles = new Map<string, string>();
    for (const handle of ["neon", "astra", "worker", "side", "queued-side"]) {
      const role = await request<RoleProfile>("/roles", 201, { handle, displayName: handle, rolePrompt: "",
        acpCommand: process.execPath, acpArgs: ["--import", tsx, script, "--peer", handle, root] });
      roles.set(handle, role.id);
    }
    await writeFile(join(root, "worker-id"), roles.get("worker")!);
    const open = (title: string) => request<View>(`/workspaces/${workspace.id}/rooms`, 201, { title });

    const setup = await open("Workspace setup gate");
    const setupCommand = { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] };
    await request(`/workspaces/${workspace.id}`, 200, { setupCommand }, "PATCH");
    await writeFile(join(root, "scenario"), "setup");
    await send(setup, "Start steering setup");
    const initializing = await until("workspace initialization", async () => {
      const current = await get(setup);
      assert(!["idle", "paused", "needs_check"].includes(current.status), JSON.stringify(current.events.slice(-5)));
      return current.taskState.setup?.status === "running" && current;
    });
    await send(setup, "Do not interrupt provisioning", steering(initializing), 409);
    await request(path(setup) + "/stop", 200, {});
    await request(`/workspaces/${workspace.id}`, 200, { setupCommand: null }, "PATCH");

    await writeFile(join(root, "scenario"), "workers");
    const room = await open("Parallel steering");
    await request(path(room), 200, { team: { ...room.taskState.team, maxConcurrency: 1 } }, "PATCH");
    await send(room, "Rejected before any execution", { mode: "steer", expectedEpoch: 1 }, 409);
    await send(room, "Missing revision", { mode: "steer" }, 400);
    const origin = await send(room, "Start steering workers");
    const partial = await turn("partial", room);
    const running = await get(room);
    const [done, active, waiting] = workers(running);
    assert.deepEqual(workers(running).map(({ workerStage }) => workerStage), ["committed", "running", "queued"]);
    assert(done!.commit && active!.worktree === partial.cwd && waiting!.goal === "Write waiting");
    const batch = org(running).workerBatch!;
    await send(room, "@side cannot steer", steering(running), 409);
    await send(room, "Stale revision", { mode: "steer", expectedEpoch: running.taskState.mandateEpoch + 1 }, 409);
    await send(room, "@side Keep chatting while task steers");
    const direct = await turn("side", room);
    const steered = await browserSends(url, running);
    await send(room, "Queue second", { mode: "queue" });
    await send(room, "@queued-side Queue direct", { mode: "queue" });
    await obsolete(partial);
    await send(room, "Duplicate stale revision", steering(running), 409);
    const shipped = await until("workers verified alongside side chat", async () => {
      const current = await get(room);
      assert(!["paused", "needs_check"].includes(current.status), JSON.stringify(current));
      return org(current).phase === "done" && current.taskState.finalCommitSha ? current : undefined;
    }).catch(async error => { throw new Error(JSON.stringify(await get(room)), { cause: error }); });
    assert.equal(shipped.taskState.taskSourceEventId, origin.id);
    assert.equal(shipped.taskState.worktreePath, running.taskState.worktreePath);
    assert.equal(shipped.taskState.taskBranch, running.taskState.taskBranch);
    assert.equal(shipped.taskState.baseCommitSha, base);
    assert.deepEqual(org(shipped).steeringEventIds, [steered.id]);
    assert.deepEqual(workers(shipped).map(({ id }) => id), batch.nodeIds);
    assert.equal(workers(shipped)[0]!.commit, done!.commit);
    assert(workers(shipped).every(({ workerStage }) => workerStage === "merged"));
    assert.equal(await git(repo, "rev-parse", done!.commit + "^"), batch.base);
    assert.deepEqual((await git(repo, "ls-tree", "--name-only", shipped.taskState.finalCommitSha!)).split("\n"),
      ["check.mjs", "done.txt", "partial.txt", "waiting.txt"]);
    const calls = (await control(root, "worker-calls")).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(calls.map(({ file, corrected }) => [file, corrected]),
      [["done", false], ["partial", false], ["partial", true], ["waiting", true]]);
    assert.equal(calls[1].cwd, calls[2].cwd);
    assert(processIdMayBeActive(direct.pid), JSON.stringify(shipped.events.filter(({ actorId }) => actorId === roles.get("side"))));
    assert(shipped.liveTurns.some(({ roleId }) => roleId === roles.get("side")));
    assert.deepEqual(shipped.queue.map(({ text }) => text), ["Queue first", "Queue second", "@queued-side Queue direct"]);
    await writeFile(join(root, "release-side"), "release");
    assert((await settled(room)).events.some(({ contentText }) => contentText?.endsWith("Side conversation completed.")));
    assert.equal(await control(root, "queue-calls"), "Queue first\nQueue second\nQueue direct\n");
    console.log("PASS production Chromium queue/steer, multipart context in verified ACP prompt, frozen Git batch, side turn and FIFO");

    await send(room, "Start follow-up discussion");
    const discussion = await turn("discussion", room);
    await send(room, discussionCorrection, steering(await get(room)));
    await obsolete(discussion);
    const discussed = await settled(room);
    assert.equal(discussed.taskState.finalCommitSha, shipped.taskState.finalCommitSha);
    assert.equal(discussed.taskState.lastAuditedTreeSha, shipped.taskState.lastAuditedTreeSha);
    assert.equal(discussed.taskState.lastTestCommand, shipped.taskState.lastTestCommand);
    assert.equal(discussed.taskState.lastTestExitCode, 0);

    await writeFile(join(root, "scenario"), "small");
    const small = await open("Short task verification steering");
    const smallOrigin = await send(small, "Start steering small");
    const smallVerificationPid = Number(await until("small verification PID", () => control(root, "small-obsolete-pid")));
    const smallVerifying = await get(small);
    const [smallWorker] = workers(smallVerifying);
    assert.equal(smallWorker?.status, "completed");
    assert(smallWorker.commit);
    await send(small, smallCorrection, steering(smallVerifying));
    await until("obsolete small verification exit", () => !processIdMayBeActive(smallVerificationPid));
    const smallShipped = await settled(small);
    assert.equal(smallShipped.taskState.taskSourceEventId, smallOrigin.id);
    assert.equal(await git(repo, "show", smallShipped.taskState.finalCommitSha + ":result.txt"), "verified-small");
    assert.deepEqual(workers(smallShipped).map(({ id, commit }) => [id, commit]), [[smallWorker.id, smallWorker.commit]]);
    assert.equal(await control(root, "small-worker-calls"), "small\n");
    console.log("PASS previous delivery preserved during Neon discussion and completed short-task worker retained during fresh verification");

    await writeFile(join(root, "scenario"), "small-editing");
    const editing = await open("Short task worker steering");
    const editingOrigin = await send(editing, "Start steering small editing");
    const editor = await turn("small-editing", editing);
    const beforeEditing = await get(editing);
    const [editingWorker] = workers(beforeEditing);
    assert(editingWorker?.worktree === editor.cwd);
    await send(editing, smallEditingCorrection, steering(beforeEditing));
    await obsolete(editor);
    const edited = await settled(editing);
    assert.equal(edited.taskState.taskSourceEventId, editingOrigin.id);
    assert.equal(edited.taskState.worktreePath, editor.cwd);
    assert.equal(await git(repo, "show", edited.taskState.finalCommitSha + ":result.txt"), "verified-small-editing");
    assert.deepEqual(workers(edited).map(({ id, status }) => [id, status]), [[editingWorker.id, "completed"]]);
    console.log("PASS interrupted short task resumed the original worker node and partial worktree");

    await writeFile(join(root, "scenario"), "checks");
    const checks = await open("Verification and review steering");
    const first = await send(checks, "Start steering checks");
    const verificationPid = Number(await until("verification PID", () => control(root, "obsolete-pid")));
    const verifying = await get(checks);
    const race = await Promise.all(Array.from({ length: 2 }, () => fetch(url + "/api" + path(checks) + "/messages", {
      method: "POST", signal: AbortSignal.timeout(8000), headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: verificationCorrection, ...steering(verifying) }),
    })));
    const statuses = race.map(({ status }) => status).sort();
    assert.deepEqual(statuses, [202, 409]);
    const accepted = await race.find(({ status }) => status === 202)!.json() as RoomEvent;
    await until("old verification process exit", () => !processIdMayBeActive(verificationPid));
    const review = await turn("obsolete-review", checks);
    const auditing = await get(checks);
    assert.equal(auditing.taskState.lastTestExitCode, 0);
    assert.equal(org(auditing).phase, "review");
    const oldHead = await git(auditing.taskState.worktreePath!, "rev-parse", "HEAD");
    const finalTest: CommandSpec = { command: process.execPath, args: ["check.mjs", root, "final"] };
    const second = await send(checks, reviewCorrection, { ...steering(auditing), test: finalTest });
    await obsolete(review);
    const latest = await turn("current-prompt", checks);
    assert.equal(latest.cwd, auditing.taskState.worktreePath);
    assert.equal(await git(latest.cwd, "rev-parse", "HEAD"), oldHead);
    const persisted = sqlite(db => {
      const room = db.prepare("SELECT task_state_json FROM rooms WHERE id = ?").get(checks.id)!;
      const events = db.prepare("SELECT id, content_text FROM events WHERE room_id = ? AND json_extract(payload_json, '$.mode') = 'steer' ORDER BY id").all(checks.id);
      return { state: JSON.parse(String(room.task_state_json)) as TaskState, events };
    });
    assert.equal(persisted.state.taskSourceEventId, first.id);
    assert.equal(persisted.state.finalCommitSha, undefined);
    assert.equal(persisted.state.lastTestExitCode, undefined);
    assert.deepEqual(persisted.state.test, finalTest);
    assert.equal(persisted.state.organization?.evidence, undefined);
    assert.deepEqual(persisted.events.map(({ id, content_text }) => [id, content_text]), [[accepted.id, verificationCorrection], [second.id, reviewCorrection]]);
    await stop(true);
    await start();
    const recovered = await until("process recheck after crash", async () => {
      const current = await get(checks);
      if (current.status !== "needs_check") return current;
      await request(path(checks) + "/resume", 409, {});
      const checked = await request<View>(path(checks) + "/recheck-processes", 200, {});
      return checked.status !== "needs_check" && checked;
    });
    assert.equal(recovered.status, "interrupted_on_restart");
    assert.deepEqual(org(recovered).steeringEventIds, [accepted.id, second.id]);
    await obsolete(latest);
    await send(checks, "No active turn after restart", steering(recovered), 409);
    await writeFile(join(root, "release-current"), "resume");
    await request(path(checks) + "/resume", 202, {});
    const final = await settled(checks);
    assert.equal(final.taskState.taskSourceEventId, first.id);
    assert.equal(await git(repo, "show", final.taskState.finalCommitSha + ":result.txt"), "verified-final");
    assert.equal(await git(repo, "rev-parse", final.taskState.finalCommitSha + "^"), base);
    assert.deepEqual(final.events.filter(({ kind }) => kind === "commit_created").map(({ contentText }) => contentText), [final.taskState.finalCommitSha]);
    assert.equal(final.events.filter(({ kind }) => kind === "test_result").length, 2);
    assert.match(org(final).evidence!.verification, /verification final/u);
    console.log("PASS verification PID, concurrent epoch gate, stale review invalidation, durable corrections and recovery with fresh evidence");

    const pending = await open("Decision gate");
    await send(pending, "Start decision");
    const awaiting = await until("decision", async () => {
      const current = await get(pending);
      return org(current)?.decision && current;
    });
    await send(pending, "Do not bypass decision", steering(awaiting), 409);
    assert.deepEqual(org(await get(pending)).decision, org(awaiting).decision);
    assert.equal(await git(repo, "rev-parse", "HEAD"), base);
    console.log("PASS idle, invalid input, side target, stale epoch, worktree setup and decision gates");
  } finally {
    try { if (daemon) await stop(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  }
}

if (process.argv[2] === "--peer") await peer(process.argv[3]!, process.argv[4]!);
else if (process.argv[2] === "--daemon") {
  const { startDaemon } = await import("../../packages/server/src/index.js");
  const daemon = await startDaemon(process.argv[3]!, 0);
  console.log("steering daemon " + daemon.url);
  process.stdin.resume();
  await once(process.stdin, "end");
  await daemon.close();
} else await verify();
