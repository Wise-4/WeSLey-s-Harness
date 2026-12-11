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
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import type { RoomEvent, RoomRecord } from "../../packages/server/src/storage/store.js";

type Scenario = "publication" | "publication-dirty" | "unknown" | "supplement";
interface Scene { scenario: Scenario; reviewer: string; count: string }
type Room = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[] };
const run = promisify(execFile);
const lineCount = async (path: string) => (await readFile(path, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).length;

async function fixture(handle: string, root: string) {
  let cwd = "", sessionId = "", url = "", mode = "readonly";
  async function rpc(method: string, params: unknown) {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    assert.equal(response.status, 200);
    return await response.json() as { result?: { tools?: { name: string }[]; isError?: boolean }; error?: unknown };
  }
  async function call(name: string, args: unknown) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert(result.result && !result.result.isError && !result.error, JSON.stringify(result));
  }
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    cwd = params.cwd; sessionId = randomUUID();
    const mcp = params.mcpServers[0]; assert(mcp && "url" in mcp); url = mcp.url;
    return { sessionId, modes: { currentModeId: mode, availableModes: [{ id: "readonly", name: "Read" }, { id: "edit", name: "Edit" }] } };
  }).onRequest(methods.agent.session.setMode, ({ params }) => { mode = params.modeId; return {}; })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const scene = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
      const prompt = params.prompt.map(block => block.type === "text" ? block.text : "").join("\n");
      const tools = (await rpc("tools/list", {})).result!.tools!.map(tool => tool.name);
      const marker = join(root, scene.scenario);
      if (tools.includes("begin_engineering")) {
        await call("begin_engineering", { acceptance: ["output.txt contains verified data"], reviewerRoleId: scene.reviewer });
      } else if (tools.includes("submit_audit")) {
        assert.equal(mode, "readonly");
        if (scene.scenario === "supplement" && await lineCount(marker + "-audits")) {
          assert(prompt.includes("LATE_MATERIAL"), "The repeated audit did not receive the new source");
          await appendFile(marker + "-material-audit", "read\n");
        }
        await appendFile(marker + "-audits", "audit\n");
        await call("submit_audit", {
          verdict: "pass", summary: "The immutable candidate meets the acceptance", findings: [],
          coverage: {
            functional: { status: "passed", detail: "File and actual check match" },
            quality: { status: "passed", detail: "One required file changed" },
            performance: { status: "unverified", detail: "No performance claim" },
          },
        });
      } else if (tools.includes("accept_result")) {
        if (scene.scenario === "supplement") {
          if (await lineCount(marker + "-accepts") === 0) {
            assert(!prompt.includes("LATE_MATERIAL"));
            await writeFile(marker + "-ready", "waiting for material");
            const until = Date.now() + 30000;
            while (!(await readFile(marker + "-release", "utf8").catch(() => ""))) {
              assert(Date.now() < until, "Late material was not released");
              await delay(20);
            }
          } else {
            assert(prompt.includes("LATE_MATERIAL"), "The fresh acceptance must receive the material");
            await appendFile(marker + "-material-accept", "read\n");
          }
        }
        await appendFile(marker + "-accepts", "accept\n");
        await call("accept_result", { summary: "Accepted once" });
      } else if (tools.includes("report")) {
        assert.equal(mode, "edit");
        const prior = await lineCount(marker + "-implementations");
        await appendFile(marker + "-implementations", "implementation\n");
        await writeFile(join(cwd, "output.txt"), "verified data\n");
        if (scene.scenario === "unknown" && prior === 0) {
          await appendFile(marker + "-side-effects", "performed\n");
          // The real provider process exits after the external action and before its prompt receipt.
          process.exit(0);
        }
        await call("report", { kind: "change", summary: "Ready for verification",
          test: { command: process.execPath, args: ["verify.mjs", scene.count] } });
      } else {
        assert.equal(handle, "neon");
      }
      await client.notify(methods.client.session.update, { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recorded " + handle + " result" },
      } });
      return { stopReason: "end_turn" };
    }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const previous = process.env.MYHARNESS_FLOW_VERSION;
  process.env.MYHARNESS_FLOW_VERSION = "9";
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-v9-publication-")));
  const repo = join(root, "repo"), data = join(root, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const git = (cwd: string, ...args: string[]) => run("git", args, { cwd, windowsHide: true }).then(r => r.stdout.trim());
  async function api<T>(path: string, status: number, method = "GET", body?: unknown) {
    const response = await fetch(daemon!.url + "/api" + path, { method, headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text(); assert.equal(response.status, status, text);
    return JSON.parse(text) as T;
  }
  async function settle(id: string) {
    const until = Date.now() + 70000;
    for (;;) {
      const room = await api<Room>("/rooms/" + id, 200);
      if (!room.hasActiveJob) return room;
      assert(Date.now() < until, JSON.stringify(room.taskState));
      await delay(25);
    }
  }
  function dbAction<T>(action: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(data, "data.sqlite"));
    try { return action(db); } finally { db.close(); }
  }
  function counts(id: string) {
    return dbAction(db => db.prepare("SELECT kind,count(*) AS n FROM events WHERE room_id=? AND kind IN('technical_result','commit_created','test_result') GROUP BY kind").all(id));
  }
  try {
    await mkdir(repo); await git(repo, "init", "--initial-branch=main", "--template=");
    await git(repo, "config", "user.name", "Harness"); await git(repo, "config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "verify.mjs"), [
      'import {readFileSync,appendFileSync} from "node:fs"; import assert from "node:assert/strict";',
      'assert.equal(readFileSync("output.txt","utf8"),"verified data\\n");',
      'appendFileSync(process.argv[2],"verified\\n"); console.log("Verified data");',
    ].join("\n"));
    await git(repo, "add", "--all"); await git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    daemon = await startDaemon(data, 0);
    const ws = await api<{ id: string }>("/workspaces", 201, "POST", { name: "Crash window", repoRoot: repo });
    const roles: Record<string, string> = {};
    for (const handle of ["neon", "astra", "reviewer"]) {
      const role = await api<RoleProfile>("/roles", 201, "POST", {
        handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", handle, root],
      });
      roles[handle] = role.id;
    }
    for (const scenario of ["publication", "publication-dirty", "unknown", "supplement"] as const) {
      const room = await api<Room>("/workspaces/" + ws.id + "/rooms", 201, "POST", { title: scenario });
      const path = "/rooms/" + room.id, marker = join(root, scenario), count = marker + "-checks";
      await writeFile(join(root, "scene.json"), JSON.stringify({ scenario, reviewer: roles.reviewer!, count } satisfies Scene));
      if (scenario === "publication" || scenario === "publication-dirty") {
        assert.match(room.id, /^[a-f0-9-]+$/);
        dbAction(db => db.exec("CREATE TRIGGER crash_result BEFORE INSERT ON events WHEN NEW.room_id='" + room.id +
          "' AND NEW.kind='technical_result' BEGIN SELECT RAISE(ABORT,'simulated result persistence interruption'); END;"));
      }
      await api(path + "/messages", 202, "POST", { text: "@astra Run the controlled recovery scenario", mode: "work" });
      if (scenario === "supplement") {
        const until = Date.now() + 70000;
        while (!(await readFile(marker + "-ready", "utf8").catch(() => ""))) {
          assert(Date.now() < until, "Astra did not reach the held acceptance");
          await delay(25);
        }
        const accepting = await api<Room>(path, 200);
        await api(path + "/messages", 202, "POST", {
          text: "LATE_MATERIAL: the result applies to the recorded local input only; consider this evidence before delivery.",
          mode: "supplement", expectedEpoch: accepting.taskState.mandateEpoch,
        });
        await writeFile(marker + "-release", "continue");
        const done = await settle(room.id);
        assert.equal(done.taskState.organization!.phase, "done", JSON.stringify(done.taskState));
        assert.equal(await lineCount(marker + "-material-audit"), 1);
        assert.equal(await lineCount(marker + "-material-accept"), 1);
        assert.equal(await lineCount(marker + "-audits"), 2);
        assert.equal(await lineCount(marker + "-accepts"), 2);
        assert.equal(await lineCount(marker + "-implementations"), 1);
        assert.equal(await lineCount(count), 1);
        const audits = dbAction(db => db.prepare("SELECT id FROM events WHERE room_id=? AND kind='work_audit' ORDER BY id").all(room.id));
        assert.equal(audits.length, 2);
        assert(done.taskState.organization!.engineering!.result!.evidenceEventIds.includes(Number(audits[1]!.id)));
        assert(!done.taskState.organization!.engineering!.result!.evidenceEventIds.includes(Number(audits[0]!.id)));
        continue;
      }
      let current = await settle(room.id);
      assert.equal(current.status, "paused", JSON.stringify(current.taskState));
      const task = current.taskState;
      assert(task.worktreePath);
      if (scenario !== "unknown") {
        assert(task.organization!.engineering!.publishing);
        assert.equal(task.organization!.engineering!.result, undefined);
        const ref = "refs/myharness/deliveries/" + room.id + "/" + task.taskSourceEventId + "-" + task.organization!.engineering!.acceptanceRevision;
        const published = await git(task.worktreePath, "rev-parse", ref);
        assert.equal(await git(task.worktreePath, "rev-parse", "HEAD"), published);
        assert.equal(counts(room.id).find(row => row.kind === "technical_result"), undefined);
        dbAction(db => db.exec("DROP TRIGGER crash_result"));
        await daemon.close(); daemon = await startDaemon(data, 0);
        if (scenario === "publication-dirty") {
          await writeFile(join(task.worktreePath, "output.txt"), "external changed data\n");
          await api(path + "/resume", 202, "POST", {});
          current = await settle(room.id);
          assert.equal(current.status, "paused");
          assert.equal(current.taskState.organization!.engineering!.result, undefined);
          assert.equal(await git(task.worktreePath, "rev-parse", ref), published);
          await writeFile(join(task.worktreePath, "output.txt"), "verified data\n");
        }
        await api(path + "/resume", 202, "POST", {});
        current = await settle(room.id);
        assert.equal(current.taskState.finalCommitSha, published);
        assert.equal(await git(task.worktreePath, "rev-parse", ref), published);
        assert.equal(current.taskState.organization!.phase, "done");
        assert.equal(await lineCount(count), 1);
        assert.equal(await lineCount(marker + "-implementations"), 1);
        assert.equal(await lineCount(marker + "-audits"), 1);
        assert.equal(await lineCount(marker + "-accepts"), 1);
        const final = new Map(counts(room.id).map(row => [row.kind, row.n]));
        assert.equal(final.get("technical_result"), 1);
        assert.equal(final.get("commit_created"), 1);
        assert.equal(final.get("test_result"), 1);
      } else {
        assert.equal(await lineCount(marker + "-side-effects"), 1);
        assert.equal(await lineCount(marker + "-implementations"), 1);
        await daemon.close(); daemon = await startDaemon(data, 0);
        await api(path + "/resume", 202, "POST", {});
        current = await settle(room.id);
        const decision = current.taskState.organization!.decision;
        assert(decision && decision.question.includes("未收到执行回执"), JSON.stringify(current.taskState));
        assert.equal(await lineCount(marker + "-implementations"), 1);
        assert.equal(await lineCount(marker + "-side-effects"), 1);
        await api(path + "/decision", 202, "POST", { cardId: decision.id, optionId: "reconciled", text: "The existing file and external action are present." });
        current = await settle(room.id);
        assert.equal(current.taskState.organization!.phase, "done", JSON.stringify(current.taskState));
        assert.equal(await lineCount(marker + "-side-effects"), 1);
        assert.equal(await lineCount(marker + "-implementations"), 2);
      }
    }
    console.log("PASS V9 publication/SQLite gap, dirty recovery refusal, unknown ACP write reconciliation, and late material invalidating acceptance without rerunning implementation");
  } finally {
    await daemon?.close();
    if (previous === undefined) delete process.env.MYHARNESS_FLOW_VERSION; else process.env.MYHARNESS_FLOW_VERSION = previous;
    await rm(root, { recursive: true, force: true });
  }
}
if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else await verify();

