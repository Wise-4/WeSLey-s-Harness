import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { OrganizationState, RoleProfile, TaskState } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { ProcessSupervisor } from "../../packages/server/src/process/process-supervisor.js";
import type { RoomRecord } from "../../packages/server/src/storage/store.js";

const script = fileURLToPath(import.meta.url);
const tsx = import.meta.resolve("tsx");
const run = promisify(execFile);
const mixed = ["one.txt", "partial.txt", "waiting.txt", "conflict.txt"];
type Scene = { name: "mixed" | "proof" | "applied"; worker: string };
type View = RoomRecord & { hasActiveJob: boolean };

async function lines(path: string) {
  return (await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  })).split("\n").filter(Boolean);
}

async function peer(role: string, control: string) {
  let endpoint = "";
  let cwd = "";
  const sessionId = randomUUID();
  await agent()
    .onRequest(methods.agent.initialize, ({ params }) => ({
      protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
    }))
    .onRequest(methods.agent.session.new, ({ params }) => {
      const server = params.mcpServers[0];
      assert(server && "url" in server);
      endpoint = server.url;
      cwd = params.cwd;
      return { sessionId, modes: { currentModeId: "edit", availableModes: [{ id: "edit", name: "Edit" }, { id: "readonly", name: "Read only" }] } };
    })
    .onRequest(methods.agent.session.setMode, () => ({}))
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const scene = JSON.parse(await readFile(join(control, "scene"), "utf8")) as Scene;
      const { name } = scene;
      const log = join(control, name + "-calls");
      const prompt = params.prompt.flatMap(part => part.type === "text" ? [part.text] : []).join("").split("</room_delta>").at(-1)!;
      const rpc = async (method: string, params: unknown) => {
        const response = await fetch(endpoint, {
          method: "POST", signal: AbortSignal.timeout(10_000),
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        const body = await response.json() as { error?: object; result?: { isError?: boolean; tools?: { name: string }[]; content?: { text: string }[] } };
        assert.equal(response.status, 200);
        assert(body.result && !body.error && !body.result.isError, JSON.stringify(body));
        return body.result;
      };
      const call = async (name: string, args: object) => {
        const result = await rpc("tools/call", { name, arguments: args });
        assert.equal(JSON.parse(result.content![0]!.text).queued, true);
      };
      const tools = (await rpc("tools/list", {})).tools!.map(({ name }) => name);
      if (tools.includes("assign_astra")) {
        await call("assign_astra", { background: "Worker recovery fixture", goal: name, constraints: [], preferences: "" });
      } else if (tools.includes("review")) {
        await call("review", { verdict: "approve", summary: "Fixture passed" });
      } else if (tools.includes("assign_workers")) {
        if (!(await lines(log)).includes("assigned")) {
          await writeFile(join(cwd, "frozen.txt"), name);
          const files = name === "mixed" ? mixed : [name + ".txt"];
          await call("assign_workers", { tasks: files.map(file => ({ roleId: scene.worker, task: `Write ${file}` })) });
          if (name === "mixed") await writeFile(join(control, "old-mcp-url"), endpoint);
          await appendFile(log, "assigned\n");
          if (name === "mixed") await new Promise(() => setInterval(() => undefined, 1000));
        } else {
          // Inspect Astra's fresh prompt, independently of the stage values in HTTP.
          await writeFile(join(control, name + "-feedback"), prompt);
          if (name !== "applied") assert(prompt.includes("Resolve child ") && prompt.includes("git diff "));
          if (name === "mixed") {
            assert.equal(await readFile(join(cwd, "shared.txt"), "utf8"), "one.txt");
            await assert.rejects(readFile(join(cwd, "conflict.txt")), { code: "ENOENT" });
            await writeFile(join(cwd, "conflict.txt"), "conflict.txt");
            await writeFile(join(cwd, "shared.txt"), "resolved");
          } else if (name === "proof") {
            assert.equal(await readFile(join(cwd, "operator.txt"), "utf8"), "operator");
            assert.equal((await run("git", ["diff", "--cached", "--name-only"], { cwd })).stdout.trim(), "operator.txt");
            await assert.rejects(readFile(join(cwd, "proof.txt")), { code: "ENOENT" });
            await writeFile(join(cwd, "proof.txt"), "proof.txt");
          }
          await call("report", { summary: "Reviewed worker output", test: { command: process.execPath, args: ["check.mjs", name] } });
        }
      } else {
        assert.equal(role, "worker");
        const file = /Write ([a-z]+\.txt)\s*$/u.exec(prompt)?.[1];
        assert(file, prompt);
        assert.equal(await readFile(join(cwd, "frozen.txt"), "utf8"), name);
        const callNumber = (await lines(log)).filter(line => line === file).length + 1;
        await appendFile(log, file + "\n");
        if (file === "partial.txt" && callNumber === 1) {
          await writeFile(join(cwd, file), "partial before crash");
          await client.notify(methods.client.session.update, { sessionId,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hidden-probe" } },
          });
          await client.notify(methods.client.session.update, { sessionId,
            update: { sessionUpdate: "tool_call", toolCallId: "checkpoint", kind: "edit", title: "Edited partial.txt", status: "in_progress" },
          });
          await new Promise(() => setInterval(() => undefined, 1000));
        }
        if (file === "partial.txt") {
          assert(prompt.includes("retained worktree"));
          assert.equal(await readFile(join(cwd, file), "utf8"), "partial before crash");
        }
        await writeFile(join(cwd, file), file);
        if (file === "one.txt" || file === "conflict.txt") await writeFile(join(cwd, "shared.txt"), file);
      }
      await client.notify(methods.client.session.update, { sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${role} finished` } },
      });
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function until<T>(label: string, poll: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await poll();
    if (result) return result;
    assert(Date.now() < deadline, "Timed out waiting for " + label);
    await delay(30);
  }
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-worker-recovery-")));
  const repo = join(root, "repo");
  const data = join(root, "state");
  let daemon: ProcessSupervisor | undefined;
  let stderr = "";
  let url = "";
  const org = (room: View) => room.taskState.organization!;
  const workers = (state: OrganizationState) => state.nodes.filter(node => node.tier === "subagent");
  const stages = (state: OrganizationState) => workers(state).map(node => node.workerStage);
  const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout.trim();
  function sqlite<T>(action: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(data, "data.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout = 3000");
      return action(db);
    } finally { db.close(); }
  }
  const stored = (id: string) => sqlite(db => {
    const row = db.prepare("SELECT task_state_json FROM rooms WHERE id = ?").get(id)!;
    return (JSON.parse(String(row.task_state_json)) as TaskState).organization!;
  });
  const childRef = (room: View, id: string) => `refs/myharness/subtasks/${room.id}/${id}`;
  async function start(previous?: string) {
    let stdout = "";
    stderr = "";
    daemon = new ProcessSupervisor(process.execPath, ["--import", tsx, script, "--daemon", data]);
    daemon.child.stdout.on("data", chunk => { stdout += String(chunk); });
    daemon.child.stderr.on("data", chunk => { stderr += String(chunk); });
    url = await until("daemon ready", () => {
      assert.equal(daemon!.child.exitCode, null, stderr);
      return /recovery daemon (http:\/\/127\.0\.0\.1:\d+)/u.exec(stdout)?.[1];
    });
    // Listening on a concurrently occupied previous port is impossible. Retry if
    // the OS happened to choose the same ephemeral port after the crash.
    if (url === previous) {
      await stop();
      await start(previous);
    }
  }
  async function stop(crash = false) {
    if (crash) await daemon!.terminate();
    else daemon!.child.stdin.end();
    const result = await daemon!.closed;
    daemon = undefined;
    if (crash) assert.notEqual(result.code, 0);
    else assert.equal(result.code, 0, stderr);
  }
  async function api<T>(path: string, status = 200, method = "GET", body?: unknown): Promise<T> {
    const response = await fetch(url + "/api" + path, {
      method, signal: AbortSignal.timeout(10_000),
      ...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, method + " " + path + " " + text);
    return JSON.parse(text) as T;
  }
  const get = (room: View) => api<View>(`/rooms/${room.id}?diff=0`);
  const resume = (room: View, status = 202) => api<View>(`/rooms/${room.id}/resume`, status, "POST");
  async function restart(room: View) {
    const previous = url;
    await stop(true);
    await start(previous);
    assert.notEqual(url, previous);
    return await until("reopened room", async () => {
      const latest = await get(room);
      if (latest.status !== "needs_check") return latest;
      await resume(latest, 409);
      const checked = await api<View>(`/rooms/${room.id}/recheck-processes`, 200, "POST");
      return checked.status !== "needs_check" && checked;
    });
  }
  async function finished(room: View) {
    const latest = await until("completed task", async () => {
      const current = await get(room);
      return !current.hasActiveJob && current;
    }, 90_000);
    assert.equal(org(latest).phase, "done", JSON.stringify(latest.taskState));
    assert.equal(latest.taskState.lastTestExitCode, 0);
    assert(latest.taskState.finalCommitSha);
    await resume(latest, 409);
    return latest;
  }
  function rejectStage(stage: "committed" | "merged") {
    // Reject just the SQLite publication after the real Git operation finishes.
    // Remove the trigger after observing the failed transition and before restarting.
    const hasStage = (row: "NEW" | "OLD") => `EXISTS (
      SELECT 1 FROM json_each(${row}.task_state_json, '$.organization.nodes')
      WHERE json_extract(value, '$.workerStage') = '${stage}'
    )`;
    sqlite(db => db.exec(`CREATE TRIGGER stop_worker_publication BEFORE UPDATE ON rooms
      WHEN ${hasStage("NEW")} AND NOT ${hasStage("OLD")}
      BEGIN SELECT RAISE(ABORT, 'fixture stopped SQLite publication'); END`));
  }
  const allowStage = () => sqlite(db => db.exec("DROP TRIGGER stop_worker_publication"));
  try {
    await mkdir(repo);
    await git(repo, "init", "--initial-branch=main", "--template=");
    await git(repo, "config", "user.name", "Harness");
    await git(repo, "config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "check.mjs"), `
      import assert from "node:assert/strict";
      import { readFileSync } from "node:fs";
      const name = process.argv[2];
      const read = file => readFileSync(file, "utf8");
      for (const file of name === "mixed" ? ${JSON.stringify(mixed)} : [name + ".txt"]) assert.equal(read(file), file);
      assert.equal(read("frozen.txt"), name);
      if (name === "mixed") assert.equal(read("shared.txt"), "resolved");
      if (name === "proof") assert.equal(read("operator.txt"), "operator");
    `);
    await git(repo, "add", "--all");
    await git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "Fixture baseline");
    await start();
    const workspace = await api<{ id: string }>("/workspaces", 201, "POST", { name: "Fixture", repoRoot: repo });
    const roles = new Map<string, string>();
    for (const handle of ["neon", "astra", "worker"]) {
      const role = await api<RoleProfile>("/roles", 201, "POST", { handle, displayName: handle, rolePrompt: "",
        acpCommand: process.execPath, acpArgs: ["--import", tsx, script, "--peer", handle, root] });
      roles.set(handle, role.id);
    }
    async function open(name: Scene["name"]) {
      await writeFile(join(root, "scene"), JSON.stringify({ name, worker: roles.get("worker")! } satisfies Scene));
      const room = await api<View>(`/workspaces/${workspace.id}/rooms`, 201, "POST", { title: name });
      await api(`/rooms/${room.id}`, 200, "PATCH", { team: { ...room.taskState.team, maxConcurrency: 1 } });
      await api(`/rooms/${room.id}/messages`, 202, "POST", { text: `Handle worker recovery ${name}` });
      return room;
    }
    const first = await open("mixed");
    await until("MCP acknowledgement", async () => (await lines(join(root, "mixed-calls"))).includes("assigned"));
    const queued = stored(first.id);
    const ids = workers(queued).map(({ id }) => id);
    assert.deepEqual(stages(queued), ["queued", "queued", "queued", "queued"]);
    assert.deepEqual(queued.workerBatch?.nodeIds, ids);
    assert.deepEqual(workers(queued).map(({ goal }) => goal), mixed.map(file => `Write ${file}`));
    assert.equal(await git(repo, "show", queued.workerBatch!.base + ":frozen.txt"), "mixed");
    assert.deepEqual(await lines(join(root, "mixed-calls")), ["assigned"]);
    let reopened = await restart(first);
    assert.equal(reopened.status, "interrupted_on_restart");
    assert.deepEqual(stages(org(reopened)), stages(queued));
    const oldEndpoint = new URL(await readFile(join(root, "old-mcp-url"), "utf8"));
    assert.equal((await fetch(url + oldEndpoint.pathname, { method: "POST", signal: AbortSignal.timeout(4000) })).status, 404);
    await api(`/roles/${roles.get("worker")}`, 409, "DELETE");
    await resume(reopened);
    await resume(reopened, 409);

    const partial = await until("mixed worker stages and public progress", async () => {
      const current = await get(first);
      return workers(org(current))[1]?.progress?.includes("Edited partial.txt") && current;
    });
    assert.deepEqual(stages(org(partial)), ["committed", "running", "queued", "queued"]);
    assert(!JSON.stringify(stored(first.id)).includes("hidden-probe"));
    const partialDir = workers(org(partial))[1]!.worktree!;
    reopened = await restart(first);
    assert.deepEqual(stages(org(reopened)), ["committed", "interrupted", "queued", "queued"]);
    assert.deepEqual(workers(org(reopened)).map(({ id }) => id), ids);
    assert.deepEqual(await lines(join(root, "mixed-calls")), ["assigned", "one.txt", "partial.txt"]);
    assert.equal(await readFile(join(partialDir, "partial.txt"), "utf8"), "partial before crash");
    assert.equal((await api<{ files: string[] }>(`/rooms/${first.id}/nodes/${ids[1]}/diff`)).files[0], "partial.txt");
    await resume(reopened);
    const completed = await finished(first);
    assert.deepEqual(stages(org(completed)), ["merged", "merged", "merged", "conflict"]);
    assert.deepEqual(workers(org(completed)).map(({ id }) => id), ids);
    assert.equal(await readFile(join(workers(org(completed))[3]!.worktree!, "shared.txt"), "utf8"), "conflict.txt");
    assert.deepEqual(await lines(join(root, "mixed-calls")), ["assigned", "one.txt", "partial.txt", "partial.txt", "waiting.txt", "conflict.txt"]);
    const feedback = await readFile(join(root, "mixed-feedback"), "utf8");
    assert(feedback.includes("Unfinished on resume:") && ids.every(id => feedback.includes(id)));
    assert.equal(org(completed).workerBatch, undefined);

    for (const [name, stage] of [["proof", "committed"], ["applied", "merged"]] as const) {
      rejectStage(stage);
      const opening = await open(name);
      const paused = await until("failed publication", async () => {
        const current = await get(opening);
        return current.status === "paused" && !current.hasActiveJob && current;
      });
      assert.match(paused.taskState.pauseReason!, /fixture stopped SQLite publication/u);
      const [child] = workers(org(paused));
      const output = await git(repo, "rev-parse", childRef(paused, child!.id));
      const parent = paused.taskState.worktreePath!;
      if (name === "proof") {
        assert.equal(child!.workerStage, "failed");
        assert.equal(child!.commit, undefined);
        assert.equal(await git(child!.worktree!, "rev-parse", "HEAD"), output);
        await writeFile(join(parent, "operator.txt"), "operator");
        await git(parent, "add", "operator.txt");
      } else {
        assert.equal(child!.workerStage, "committed");
        assert(org(paused).workerBatch?.integration?.nodeIds.includes(child!.id));
        assert.equal(await readFile(join(parent, "applied.txt"), "utf8"), "applied.txt");
      }
      allowStage();
      reopened = await restart(opening);
      const [recovered] = workers(org(reopened));
      assert.equal(recovered!.id, child!.id);
      assert.equal(recovered!.commit, output);
      assert.equal(recovered!.workerStage, stage);
      await resume(reopened);
      const result = await finished(opening);
      assert.deepEqual(stages(org(result)), [name === "proof" ? "conflict" : "merged"]);
      assert.deepEqual(await lines(join(root, name + "-calls")), ["assigned", `${name}.txt`]);
      assert.equal((await api<{ target: string }>(`/rooms/${opening.id}/nodes/${child!.id}/diff`)).target, output);
    }
    const separate = await startDaemon(join(root, "separate"), 0);
    try {
      assert.equal((await fetch(`${separate.url}/api/rooms/${first.id}`, { signal: AbortSignal.timeout(4000) })).status, 404);
    } finally { await separate.close(); }
    assert.equal(await git(repo, "status", "--porcelain"), "");
    console.log("Worker recovery passed: durable acknowledgement, changed ports, partial/queued resume, atomic child output, parent apply recovery, conflicts, and isolated data");
  } finally {
    if (daemon) await stop().catch(async () => { if (daemon) await daemon.terminate(); });
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[2] === "--peer") await peer(process.argv[3]!, process.argv[4]!);
else if (process.argv[2] === "--daemon") {
  const daemon = await startDaemon(process.argv[3]!, 0);
  console.log("recovery daemon " + daemon.url);
  process.stdin.resume();
  await once(process.stdin, "end");
  await daemon.close();
} else await verify();
