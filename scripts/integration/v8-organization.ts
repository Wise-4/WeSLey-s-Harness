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
import type { ManagedWorktree, RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomRecord, RoomEvent } from "../../packages/server/src/storage/store.js";

type Scenario = "access" | "small" | "large" | "fuse" | "choice" | "conflict" | "explore" | "stop" | "regression";
interface Scene { name: Scenario; worker: string; astra?: string; path: string; capacity: number }
interface WorkerLog { filename: string; cwd: string; pid: number; state: "start" | "end" }
type Room = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[] };
const run = promisify(execFile);
const preference = { target: "preference", action: "upsert", key: "portable", section: "Engineering", content: "Use portable Node APIs", reason: "Explicit operator requirement" };
const card = { question: "Choose the output format", options: [{ id: "plain", label: "Plain text" }, { id: "json", label: "JSON" }] };
const workerProfile = { displayName: "Portable Build Specialist", model: "fixture-build", effort: "high" as const,
  rolePrompt: "Portable Node, regression verification and Git worktree isolation. ".repeat(5) + "Preserve Unicode filenames." };

async function fixture(handle: string, root: string) {
  let cwd = "";
  let sessionId = "";
  let url = "";
  let mode = "readonly";
  const readLines = async (file: string) => (await readFile(file, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
  async function rpc(method: string, params: unknown) {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8_000) });
    assert(response.ok);
    return await response.json() as { error?: unknown; result?: { tools?: { name: string }[]; isError?: boolean } };
  }
  async function call(name: string, args: unknown, allowed = true) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert.equal(!!result.result && !result.result.isError && !result.error, allowed, JSON.stringify({ name, result }));
  }
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    cwd = params.cwd;
    sessionId = randomUUID();
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    url = server.url;
    const configOptions = handle === "worker" ? [["model", workerProfile.model], ["effort", workerProfile.effort]].map(([id, value]) => ({
      id: id!, name: id!, type: "select" as const, currentValue: value!, options: [{ value: value!, name: value! }],
    })) : undefined;
    return { sessionId, configOptions, modes: { currentModeId: mode, availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
  }).onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const scene = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
      const { name, path, worker, capacity } = scene;
      const prompt = params.prompt.map((block) => block.type === "text" ? block.text : "").join("");
      const tools = (await rpc("tools/list", {})).result!.tools!.map((tool) => tool.name);
      const permission = async (value: string, expected: "allow" | "deny") => {
        const { outcome } = await client.request(methods.client.session.requestPermission, { sessionId, toolCall: {
          toolCallId: randomUUID(), title: value, kind: "execute", rawInput: { command: value },
        }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
        assert.deepEqual(outcome, { outcome: "selected", optionId: expected });
      };
      if (tools.includes("assign_astra") || tools.includes("assign_workers")) {
        const roster = JSON.parse(prompt.split("\n").find((line) => line.startsWith('{"neonRoleId":'))!) as {
          subagentRoleIds: string[]; roles: Array<Partial<typeof workerProfile> & {
            id: string; handle: string; eligibleForAssignment: boolean; performance?: unknown; experience?: unknown;
          }>;
        };
        const entry = roster.roles.find(({ id }) => id === worker);
        assert(entry);
        if (tools.includes("assign_astra")) {
          assert.deepEqual(entry, { id: worker, handle: "worker", ...workerProfile, eligibleForAssignment: true });
        } else {
          const { performance, experience, ...card } = entry;
          assert(performance && experience);
          assert.deepEqual(card, { id: worker, handle: "worker", model: workerProfile.model, eligibleForAssignment: true });
        }
        assert.equal(roster.roles.find(({ handle }) => handle === "astra")?.eligibleForAssignment, roster.subagentRoleIds.length === 0);
      }
      const log = (entry: WorkerLog) => appendFile(join(path, "workers"), JSON.stringify(entry) + "\n");
      const counter = async (key: string) => {
        const filename = join(path, key);
        const index = (await readLines(filename)).length;
        await appendFile(filename, handle + "\n");
        return index;
      };
      const test = { command: process.execPath, args: ["check.mjs", name] };
      let message = "finished " + handle;
      if (name === "access") {
        assert.equal(handle, "neon");
        assert.equal(mode, "edit");
        assert.equal(cwd, join(root, "repo"));
        assert(!prompt.includes("This turn is read-only."));
        await permission("node --version", "allow");
        await permission("git push origin HEAD", "allow");
        await permission("npm publish", "allow");
        await permission("echo bad > .git/HEAD", "deny");
        await writeFile(join(cwd, "access.txt"), "edited main repository");
      } else if (tools.includes("assign_astra")) {
        assert.equal(handle, "neon");
        assert.equal(mode, "edit");
        assert.equal(cwd, join(root, "repo"));
        if (name === "explore") {
          if (prompt.includes("research result 1") && prompt.includes("research result 2")) message = "Compared both research reports";
          else await call("explore", { tasks: [1, 2].map((index) => ({ roleId: worker, task: "Investigate " + index })) });
        } else if (name === "small") {
          await call("upsert_memory_entry", preference);
          await call("assign_small", { roleId: scene.astra, task: "Disallowed outside the selected pool", test }, false);
          await call("assign_small", { roleId: worker, task: "Write fixture file small.txt", test });
        } else {
          assert(prompt.includes("Use portable Node APIs"), "neon did not receive preference.md");
          await call("assign_astra", { background: "V8 regression", goal: name, constraints: ["Local worktree only"], preferences: "Use portable Node APIs" });
        }
      } else if (tools.includes("assign_workers")) {
        assert.equal(handle, "astra");
        assert.equal(mode, "edit");
        assert(prompt.includes("Use portable Node APIs"), "neon preference summary missing from engineering assignment");
        await call("upsert_memory_entry", preference, false);
        const round = await counter("engineering");
        if (name === "choice" && round === 0) {
          await call("escalate_functional", card);
        } else if (["large", "conflict", "stop", "regression"].includes(name) && round === 0) {
          await call("assign_workers", { tasks: ["one.txt", "two.txt", "three.txt"].map((filename) => ({
            roleId: name === "large" && filename === "three.txt" ? scene.astra : worker,
            task: "Write fixture file " + filename,
          })) });
        } else {
          if (name === "choice") {
            assert(prompt.includes("Operator decision:") && prompt.includes("Plain text"));
            await writeFile(join(cwd, "choice"), "plain");
          } else if (name === "large" || name === "conflict" || name === "regression") {
            if (name === "regression" && round === 2) {
              assert(prompt.includes("Regression failed") && prompt.includes("exit=7") && prompt.includes("integrated marker missing"));
              await writeFile(join(cwd, "integrated.txt"), "verified");
            }
            if (name === "conflict" && round === 1) {
              assert(prompt.includes("Resolve child") && prompt.includes("git diff "));
              await writeFile(join(cwd, "conflicting"), "resolved");
            }
            for (const file of ["one.txt", "two.txt", "three.txt"]) {
              if (name === "conflict") await writeFile(join(cwd, file), file);
              else assert.equal(await readFile(join(cwd, file), "utf8"), file);
            }
          } else await writeFile(join(cwd, "fuse"), "done");
          if (name === "large" && round > 1) {
            assert(prompt.includes("Tidy the names"));
            await writeFile(join(cwd, "revision"), "tidied");
          }
          await call("report", { summary: "Implementation and functional checks ready", test });
        }
      } else if (handle === "worker" && name === "explore") {
        assert.equal(mode, "readonly");
        assert(!tools.includes("assign_workers"));
        const outcome = await client.request(methods.client.session.requestPermission, { sessionId, toolCall: {
          toolCallId: randomUUID(), title: "Edit file", kind: "edit", locations: [{ path: join(cwd, "sample.txt") }] },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
        assert.deepEqual(outcome.outcome, { outcome: "selected", optionId: "deny" });
        message = "research result " + prompt.match(/Investigate (\d)$/u)![1];
      } else if (handle === "worker" || handle === "astra") {
        assert.equal(mode, "edit");
        assert(!tools.includes("assign_workers") && !tools.includes("review"));
        await call("upsert_memory_entry", preference, false);
        const filename = prompt.match(/Write fixture file ([a-z]+\.txt)\s*$/u)?.[1];
        assert(filename, prompt);
        const event = { filename, cwd, pid: process.pid };
        await log({ ...event, state: "start" });
        if (name === "large" && filename !== "three.txt") {
          const deadline = Date.now() + 12000;
          while ((await readLines(join(path, "workers"))).length < capacity) {
            assert(Date.now() < deadline, "Expected overlapping ACP worker processes");
            await delay(20);
          }
        }
        await writeFile(join(cwd, filename), filename);
        if (name === "stop") {
          await appendFile(join(path, "waiting"), cwd + "\n");
          await new Promise(() => setInterval(() => undefined, 1000));
        }
        if (name === "conflict") await writeFile(join(cwd, "conflicting"), filename);
        await log({ ...event, state: "end" });
      } else {
        assert.equal(handle, "neon");
        assert.equal(mode, "readonly");
        if (!tools.includes("review")) {
          assert(prompt.includes(card.question));
          await call("escalate_functional", card);
        } else {
          assert(prompt.includes("exit=0") && prompt.includes("fixture checks passed") && prompt.includes("diff --git"));
          const revision = await counter("reviews");
          const revise = name === "fuse" || name === "large" && revision === 0;
          await call("review", { verdict: revise ? "revise_non_functional" : "approve", summary: revise ? "Tidy the names" : "Delivered verified changes" });
          message = "review complete";
        }
      }
      await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: message } } });
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-v8-")));
  const repo = join(root, "repo");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "Harness");
    await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "check.mjs"), [
      'import {readFileSync, existsSync} from "node:fs"; import assert from "node:assert/strict";',
      'const name = process.argv[2];',
      'const files = name === "small" ? ["small.txt"] : ["large", "conflict", "regression"].includes(name) ? ["one.txt", "two.txt", "three.txt"] : [name];',
      'for (const file of files) assert.equal(readFileSync(file, "utf8"), file === "fuse" ? "done" : file === "choice" ? "plain" : file);',
      'if (name === "conflict") assert.equal(readFileSync("conflicting", "utf8"), "resolved");',
      'if (name === "regression" && !existsSync("integrated.txt")) { console.error("integrated marker missing"); process.exit(7); }',
      'if (name === "regression") assert.equal(readFileSync("integrated.txt", "utf8"), "verified");',
      'console.log("fixture checks passed");',
    ].join("\n"));
    await git("add", "--all");
    await git("-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    daemon = await startDaemon(join(root, "state"), 0);
    async function api<T>(path: string, expected: number, method = "GET", body?: unknown) {
      const response = await fetch(daemon!.url + "/api" + path, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await response.text();
      assert.equal(response.status, expected, method + " " + path + " " + text);
      return JSON.parse(text) as T;
    }
    const workspace = await api<{ id: string }>("/workspaces", 201, "POST", { name: "Fixture", repoRoot: repo });
    const roles: Record<string, string> = {};
    for (const handle of ["neon", "astra", "worker"]) {
      const role = await api<RoleProfile>("/roles", 201, "POST", { handle, displayName: handle, rolePrompt: "",
        ...(handle === "worker" && workerProfile), acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", handle, root] });
      roles[handle] = role.id;
    }
    const settled = async (path: string) => {
      const deadline = Date.now() + 120000;
      for (;;) {
        const room = await api<Room>(path, 200);
        if (!room.hasActiveJob) {
          assert(!["paused", "needs_check"].includes(room.status), JSON.stringify(room.taskState));
          return room;
        }
        assert(Date.now() < deadline, JSON.stringify(room.taskState));
        await delay(40);
      }
    };
    {
      const path = "/rooms/" + (await api<Room>("/workspaces/" + workspace.id + "/rooms", 201, "POST", { title: "Main repository access" })).id;
      for (const text of ["把当前版本提交到 github", "检查当前状态", "@neon git push origin HEAD"] as const) {
        await writeFile(join(root, "scene.json"), JSON.stringify({
          name: "access", worker: roles.worker!, path: root, capacity: 1,
        } satisfies Scene));
        await api(path + "/messages", 202, "POST", { text });
        const result = await settled(path);
        assert.equal(result.events.findLast(({ kind }) => kind === "agent_message")?.contentText, "finished neon");
        assert.equal(result.taskState.worktreePath, undefined);
        assert.equal(await readFile(join(repo, "access.txt"), "utf8"), "edited main repository");
        await rm(join(repo, "access.txt"));
      }
    }
    let writeEvent: { roomId: string; eventId: number } | undefined;
    for (const name of ["small", "large", "choice", "fuse", "conflict", "explore", "stop", "regression"] as const) {
      const path = join(root, name);
      await mkdir(path);
      const capacity = ["large", "explore", "stop"].includes(name) ? 2 : 1;
      await writeFile(join(root, "scene.json"), JSON.stringify({ name, worker: roles.worker!, astra: roles.astra!, path, capacity } satisfies Scene));
      const room = await api<Room>("/workspaces/" + workspace.id + "/rooms", 201, "POST", { title: name });
      const route = "/rooms/" + room.id;
      assert.equal(room.taskState.team?.maxConcurrency, 10);
      assert.deepEqual(room.taskState.team?.subagentRoleIds, []);
      const subagentRoleIds = name === "small" ? [roles.worker] : [];
      await api(route, 200, "PATCH", { team: { ...room.taskState.team, subagentRoleIds, maxConcurrency: capacity } });
      await api(route + "/messages", 202, "POST", { text: "Handle fixture " + name });
      if (name === "stop") {
        const deadline = Date.now() + 60000;
        while ((await readFile(join(path, "waiting"), "utf8").catch(() => "")).trim().split("\n").length < 2) {
          assert(Date.now() < deadline, "Parallel workers did not reach the stop barrier");
          await delay(30);
        }
        const active = await api<Room & { liveTurns: { roleId: string; turnId: string }[] }>(route, 200);
        const workerTurn = active.liveTurns.find((turn) => turn.roleId === roles.worker)!;
        await api(route + "/turns/" + workerTurn.turnId + "/stop", 200, "POST", {});
        const stopped = await api<Room>(route, 200);
        assert.equal(stopped.status, "paused");
        assert(!stopped.hasActiveJob);
        const children = stopped.taskState.organization!.nodes.filter((node) => node.tier === "subagent");
        assert.equal(children.length, 3);
        assert.equal(children.filter(({ workerStage }) => workerStage === "queued").length, 1);
        const worktrees = await api<ManagedWorktree[]>("/workspaces/" + workspace.id + "/worktrees", 200);
        for (const node of children.filter(({ workerStage }) => workerStage !== "queued")) {
          assert.equal(node.status, "stopped");
          assert.equal(node.workerStage, "interrupted");
          const retained = worktrees.find((tree) => tree.path === node.worktree);
          assert(retained?.dirty && retained.canClean && !retained.canPrune);
          const changes = await api<{ files: string[] }>(route + "/nodes/" + node.id + "/diff", 200);
          assert.equal(changes.files.length, 1, "Keep the worker's partial work after Stop");
        }
        continue;
      }
      let result = await settled(route);
      let org = result.taskState.organization!;
      if (name === "explore") {
        assert.equal(result.taskState.inboxGroup, "idle");
        assert.equal(org.briefing?.summary, "Compared both research reports");
        assert.equal(org.nodes.filter((node) => node.tier === "subagent" && node.status === "completed").length, 2);
        continue;
      }
      if (name === "choice" || name === "fuse") {
        assert.equal(result.taskState.inboxGroup, "decision");
        const decision = org.decision!;
        assert(decision?.options.length >= 2);
        if (name === "fuse") {
          assert.equal(decision.kind, "revision_limit");
          assert.equal(org.revisionCount, 2);
          assert.equal((await readFile(join(path, "reviews"), "utf8")).trim().split("\n").length, 3);
          assert.equal(result.taskState.finalCommitSha, undefined);
          continue;
        }
        await daemon.close();
        daemon = await startDaemon(join(root, "state"), 0);
        const reopened = await api<Room>(route, 200);
        assert.deepEqual(reopened.taskState.organization?.decision, decision);
        assert(!reopened.hasActiveJob);
        assert.equal(decision.kind, "functional");
        assert.equal(decision.question, card.question);
        await api(route + "/decision", 409, "POST", { cardId: decision.id, optionId: "unknown" });
        await api(route + "/decision", 202, "POST", { cardId: decision.id, optionId: "plain" });
        await api(route + "/decision", 409, "POST", { cardId: decision.id, optionId: "plain" });
        result = await settled(route);
        org = result.taskState.organization!;
      }
      assert.equal(result.taskState.inboxGroup, "merge");
      assert.equal(result.taskState.lastTestExitCode, 0);
      assert.equal(org.phase, "done");
      assert.equal(org.briefing?.summary, "Delivered verified changes");
      assert(org.nodes.every((node) => node.status === "completed" && node.endedAt! >= node.startedAt));
      assert.equal((await git("rev-parse", result.taskState.finalCommitSha + "^{tree}")).stdout.trim(), org.evidence?.tree);
      if (name === "regression") {
        const results = result.events.filter((event) => event.kind === "test_result");
        const payloads = results.map((event) => event.payload as { code: number; tree: string });
        assert.deepEqual(payloads.map((payload) => payload.code), [7, 0]);
        assert.notEqual(payloads[0]!.tree, payloads[1]!.tree);
        assert.equal(payloads[1]!.tree, org.evidence?.tree);
        const retries = result.events.filter((event) => event.id > results[0]!.id && event.id < results[1]!.id);
        assert(retries.some((event) => event.actorId === roles.astra));
        assert(!retries.some((event) => event.actorId === roles.neon || event.kind === "commit_created"));
        assert.equal((await readFile(join(path, "reviews"), "utf8")).trim(), "neon");
      }
      if (name === "small") {
        assert.deepEqual(org.nodes.map((node) => node.tier), ["neon", "subagent"]);
        const worker = org.nodes[1]!;
        const changes = await api<{ target: string; files: string[] }>(route + "/nodes/" + worker.id + "/diff", 200);
        assert.deepEqual(changes.files, ["small.txt"]);
        assert.equal(changes.target, worker.commit);
        const event = result.events.find((event) => event.kind === "memory.updated")!;
        writeEvent = { roomId: room.id, eventId: event.id };
      }
      if (name === "large" || name === "conflict") {
        const workers = org.nodes.filter((node) => node.tier === "subagent");
        assert.equal(workers.length, 3);
        assert.equal(new Set(workers.map((node) => node.worktree)).size, 3);
        assert.deepEqual(workers.map(({ roleId }) => roleId).toSorted(), [
          roles.worker, roles.worker, name === "large" ? roles.astra : roles.worker,
        ].toSorted());
        assert(workers.every((node) => node.commit && node.changes && node.parentId === org.nodes.find((n) => n.tier === "astra")!.id));
        for (const node of workers) {
          const retained = await api<{ target: string; files: string[] }>(route + "/nodes/" + node.id + "/diff", 200);
          assert.equal(retained.target, node.commit);
          assert(retained.files.length);
        }
        const timeline: WorkerLog[] = (await readFile(join(path, "workers"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
        assert.equal(new Set(timeline.filter((event) => event.state === "start").map((event) => event.pid)).size, workers.length);
        let peak = 0, active = 0;
        for (const event of timeline) { active += event.state === "start" ? 1 : -1; peak = Math.max(peak, active); }
        assert.equal(peak, capacity);
        if (name === "large") {
          assert.equal(org.revisionCount, 1);
          assert.equal(await readFile(join(result.taskState.worktreePath!, "revision"), "utf8"), "tidied");
        }
      }
    }
    assert(writeEvent);
    await api("/memory/undo", 200, "POST", writeEvent);
    assert(!(await api<{ markdown: string }>("/memory/profile?target=preference", 200)).markdown.includes("portable"));
    assert.deepEqual((await git("status", "--porcelain")).stdout, "");
    console.log("V8 passed: editable neon/direct turns, per-message push authorization, full roster and optional pool, same-role workers, verified merge, revision fuse, restart/decision, conflict recovery, preference ownership, read-only exploration, parallel Stop and regression repair");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
