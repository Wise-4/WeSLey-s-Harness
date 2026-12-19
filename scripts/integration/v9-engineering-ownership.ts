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
import type { RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomEvent, type RoomRecord } from "../../packages/server/src/storage/store.js";
import { allRoomEvents } from "./fixtures/room-events.js";

type Scenario = "diagnosis" | "poc" | "proposal" | "change" | "foreign" | "rework" | "fuse" | "stale" | "acceptance" | "diff-reception";
interface Scene {
  scenario: Scenario;
  source: number;
  foreign: number;
  reviewer: string;
  root: string;
  roomId: string;
}
type Room = RoomRecord & { hasActiveJob: boolean; events: RoomEvent[] };
const run = promisify(execFile);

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
    return await response.json() as { result?: { tools?: { name: string }[]; isError?: boolean; content?: {text?:string}[] }; error?: unknown };
  }
  async function call(name: string, args: unknown) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert(!result.error && result.result && !result.result.isError, JSON.stringify(result));
  }
  await agent().onRequest(methods.agent.initialize, ({ params }) => ({
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
  })).onRequest(methods.agent.session.new, ({ params }) => {
    cwd = params.cwd;
    sessionId = randomUUID();
    const server = params.mcpServers[0];
    assert(server && "url" in server);
    url = server.url;
    return { sessionId, modes: { currentModeId: mode,
      availableModes: [{ id: "readonly", name: "Read only" }, { id: "edit", name: "Edit" }] } };
  }).onRequest(methods.agent.session.setMode, ({ params }) => {
    mode = params.modeId;
    return {};
  }).onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const scene = JSON.parse(await readFile(join(root, "scene.json"), "utf8")) as Scene;
    const tools = (await rpc("tools/list", {})).result!.tools!.map(({ name }) => name);
    const text = params.prompt.map(block => block.type === "text" ? block.text : "").join("\n");
    const send = (body: string) => client.notify(methods.client.session.update, {
      sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } },
    });
    await appendFile(join(root, "turns.jsonl"), JSON.stringify({ scenario: scene.scenario, handle, cwd, mode, sessionId, tools }) + "\n");

    if (scene.scenario === "poc" && handle === "reviewer") {
      const side = text.endsWith("experiment-left") ? "left" : "right";
      assert(text.endsWith("experiment-" + side));
      assert.equal(mode, "edit");
      await writeFile(join(cwd,"probe-marker"),side);
      await writeFile(join(root,"ready-" + side),cwd);
      const other = side === "left" ? "right" : "left";
      const deadline = Date.now() + 15000;
      let otherDirectory = "";
      while (!otherDirectory) {
        otherDirectory = await readFile(join(root,"ready-" + other),"utf8").catch(() => "");
        assert(Date.now() < deadline, "Both investigators must run concurrently");
        if (!otherDirectory) await delay(20);
      }
      assert.notEqual(cwd,otherDirectory);
      assert.equal(await readFile(join(cwd,"probe-marker"),"utf8"),side);
      await send("INDEPENDENT_EVIDENCE_" + side);
    } else if (tools.includes("submit_audit")) {
      assert.equal(handle, "reviewer");
      assert.equal(mode, "edit");
      assert(text.includes("acceptanceRevision") && text.includes("fixture verification passed"));
      assert(!tools.includes("assign_workers") && !tools.includes("accept_result"));
      const auditFile = join(root, scene.scenario + "-audits");
      const first = !(await readFile(auditFile, "utf8").catch(() => "")).length;
      await appendFile(auditFile, "reviewed\n");
      if (first && scene.scenario === "stale") {
        const writer = await readFile(join(root, scene.scenario + "-writer"), "utf8");
        await writeFile(join(writer, "output.txt"), "concurrent external edit\n");
      }
      if (first && scene.scenario === "acceptance") {
        const store = new Store(join(root, "state", "data.sqlite"));
        const room = store.rooms.getRoom(scene.roomId)!;
        const org = room.taskState.organization!;
        store.rooms.updateRoom({ ...room, taskState: { ...room.taskState, organization: { ...org, engineering: {
          ...org.engineering!, acceptance: [...org.engineering!.acceptance, "Recheck the same tree against the latest operator acceptance"],
          acceptanceRevision: org.engineering!.acceptanceRevision + 1,
        } } } });
        store.close();
      }
      const revise = scene.scenario === "fuse" || scene.scenario === "rework" && first;
      const report = {
        verdict: revise ? "revise" : "pass", summary: revise ? "Independent review asks for another implementation check" : "Independent reviewer observed correct output",
        findings: revise ? ["The independent review requires a focused repair"] : [],
        coverage: {
          functional: { status: "passed", detail: "output.txt and the daemon's verification match the requested output" },
          quality: { status: "passed", detail: "Only the required output file changed" },
          performance: { status: "unverified", detail: "No comparable performance baseline was measured" },
        },
      };
      if (scene.scenario === "change") {
        const candidate = join(cwd,"output.txt");
        const original = await readFile(candidate,"utf8");
        const parent = await readFile(join(root, "change-writer"),"utf8");
        assert.notEqual(cwd,parent);
        await writeFile(candidate,"reviewer-only experiment\n");
        assert.equal(await readFile(join(parent,"output.txt"),"utf8"),original);
        const altered = await rpc("tools/call",{name:"submit_audit",arguments:report});
        assert(altered.result?.isError && altered.result.content?.some(e=>e.text?.includes("differs from the verified candidate")));
        await writeFile(candidate,original);
      }
      await call("submit_audit", report);
      if (first && scene.scenario === "change") await writeFile(join(cwd,"after-verdict"),"post-report scratch change");
      await send("Independent functional audit completed");
    } else if (tools.includes("accept_result")) {
      assert.equal(handle, "astra");
      assert.equal(mode, "edit");
      assert(text.includes("No comparable performance baseline"));
      assert(!tools.includes("begin_engineering") && !tools.includes("assign_workers"));
      await call("accept_result", { summary: "Accepted the verified output and recorded performance limits" });
      await send("Engineering result accepted");
    } else if (tools.includes("begin_engineering")) {
      assert.equal(handle, "astra");
      assert.equal(mode, "edit");
      if (scene.scenario === "diff-reception") {
        assert.equal(await readFile(join(cwd,"output.txt"),"utf8"),"accepted output\n");
        const writer = await readFile(join(root,"change-writer"),"utf8");
        assert.notEqual(cwd,writer);
        await writeFile(join(cwd,"output.txt"),"trial only\n");
        await call("propose_work",{summary:"Rechecked the exact selected diff",sourceEventIds:[scene.source]});
      } else if (scene.scenario === "poc" && !text.includes("INDEPENDENT_EVIDENCE_right")) {
        await call("explore", {tasks:["experiment-left","experiment-right"].map(task => ({roleId:scene.reviewer,task}))});
      } else if (scene.scenario === "proposal") {
        await call("propose_work", { summary: "Propose a focused repair and its acceptance test", sourceEventIds: [scene.source] });
      } else if (["change", "rework", "fuse", "stale", "acceptance"].includes(scene.scenario)) {
        await call("begin_engineering", { acceptance: ["output.txt contains the requested value"], reviewerRoleId: scene.reviewer });
      } else if (scene.scenario === "foreign") {
        const denied = await rpc("tools/call",{ name:"report", arguments: { kind:"diagnosis",summary:"Wrong room",
          evidenceEventIds:[scene.foreign],limitations:["Unrelated evidence"] } });
        assert(denied.result?.isError && denied.result.content?.some(e=>e.text?.includes("existing visible event")), JSON.stringify(denied));
        await writeFile(join(root,"foreign-denied"),"rejected at the live MCP boundary");
      } else {
        await call("report", {
          kind: scene.scenario === "poc" ? "poc" : "diagnosis",
          summary: scene.scenario === "poc" ? "The tiny experiment separates the two hypotheses" : "The observed input explains the behavior",
          evidenceEventIds: [scene.source],
          limitations: ["This result applies to the supplied input"],
          ...(scene.scenario === "poc" && { experiment: {
            expectation: "The supplied example should distinguish two outcomes",
            observation: "The input matches the first outcome", scope: "This supplied example only",
          } }),
        });
      }
      await send("Astra recorded its next step");
    } else if (tools.includes("report")) {
      assert.equal(handle, "astra");
      assert.equal(mode, "edit");
      await writeFile(join(root, scene.scenario + "-writer"), cwd);
      await appendFile(join(root, scene.scenario + "-implementations"), "implementation\n");
      await writeFile(join(cwd, "output.txt"), "accepted output\n");
      await call("report", { kind: "change", summary: "Implementation is ready for independent verification",
        test: { command: process.execPath, args: ["verify.mjs", join(root, scene.scenario + "-verification-count")] } });
      await send("Implementation finished");
    } else assert.fail("Unexpected fixture turn after direct Astra acceptance: " + handle);
    return { stopReason: "end_turn" };
  }).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)).closed;
}

async function verify() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-v9-ownership-")));
  const repo = join(root, "repo");
  const data = join(root, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const git = (...args: string[]) => run("git", args, { cwd: repo, windowsHide: true });
  async function api<T>(path: string, status: number, method = "GET", body?: unknown) {
    const response = await fetch(daemon!.url + "/api" + path, {
      method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.text();
    assert.equal(response.status, status, path + " " + result);
    return JSON.parse(result) as T;
  }
  async function settled(id: string) {
    const until = Date.now() + 80000;
    for (;;) {
      const room = await api<Room>("/rooms/" + id, 200);
      if (!room.hasActiveJob) return room;
      assert(Date.now() < until, "V9 did not settle");
      await delay(30);
    }
  }
  try {
    await mkdir(repo);
    await git("init", "--initial-branch=main", "--template=");
    await git("config", "user.name", "Harness");
    await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(repo, "verify.mjs"), [
      'import assert from "node:assert/strict";',
      'import {readFileSync,appendFileSync} from "node:fs";',
      'assert.equal(readFileSync("output.txt","utf8"),"accepted output\\n");',
      'appendFileSync(process.argv[2],"verified\\n");',
      'console.log("fixture verification passed");',
    ].join("\n"));
    await git("add", "--all");
    await git("-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    daemon = await startDaemon(data, 0);
    const workspace = await api<{ id: string }>("/workspaces", 201, "POST", { name: "V9", repoRoot: repo });
    const roles: Record<string, string> = {};
    for (const handle of ["neon", "astra", "reviewer"]) {
      const role = await api<RoleProfile>("/roles", 201, "POST", {
        handle, displayName: handle, rolePrompt: "", acpCommand: process.execPath,
        acpArgs: ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--fixture", handle, root],
      });
      roles[handle] = role.id;
    }
    const foreignRoom = await api<Room>("/workspaces/" + workspace.id + "/rooms", 201, "POST", { title: "Foreign evidence" });
    let foreign: number;
    {
      const store = new Store(join(data, "data.sqlite"));
      foreign = store.roomEvents.appendEvent(foreignRoom, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "Foreign record" }).id;
      store.close();
    }
    for (const scenario of ["diagnosis", "poc", "proposal", "foreign", "rework", "stale", "acceptance", "fuse", "change"] as const) {
      const room = await api<Room>("/workspaces/" + workspace.id + "/rooms", 201, "POST", { title: scenario });
      let source: number;
      {
        const store = new Store(join(data, "data.sqlite"));
        source = store.roomEvents.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "Handle " + scenario }).id;
        store.rooms.updateRoom({ ...room, status: "paused", taskState: {
          ...room.taskState, team: { ...room.taskState.team!, neonRoleId: roles.neon! }, taskSourceEventId: source,
          organization: { flowVersion: 9, phase: "astra", request: "Handle " + scenario, revisionCount: 0, nodes: [], sourceEventIds: [source] },
        } });
        store.close();
      }
      const scene: Scene = { scenario, source, foreign, reviewer: roles.reviewer!, root, roomId: room.id };
      await writeFile(join(root, "scene.json"), JSON.stringify(scene));
      await api("/rooms/" + room.id + "/resume", 202, "POST", {});
      let done = await settled(room.id);
      if (scenario === "foreign") {
        assert.equal(done.status, "paused");
        assert.equal(done.taskState.organization?.engineering?.result, undefined);
        assert.equal(await readFile(join(root,"foreign-denied"),"utf8"),"rejected at the live MCP boundary");
        assert.match(done.taskState.pauseReason!, /Astra must record/);
        assert(!done.events.some(e => e.kind === "technical_result"));
        continue;
      }
      if (scenario === "fuse") {
        assert.equal(done.status, "awaiting_approval", JSON.stringify(done.taskState));
        const before = await readFile(join(root, scenario + "-implementations"), "utf8");
        assert.equal(before.trim().split("\n").length, 3);
        assert.equal(done.taskState.organization!.decision!.kind, "revision_limit");
        await api("/rooms/" + room.id + "/decision", 202, "POST", {
          cardId: done.taskState.organization!.decision!.id, optionId: "review",
        });
        done = await settled(room.id);
        assert.equal(done.taskState.organization!.decision!.kind, "revision_limit");
        assert.equal(await readFile(join(root, scenario + "-implementations"), "utf8"), before);
        assert.equal(done.taskState.finalCommitSha, undefined);
        continue;
      }
      if (["rework", "stale", "acceptance"].includes(scenario)) {
        assert.equal(done.status, "idle", JSON.stringify(done.taskState));
        assert.equal(done.taskState.organization!.engineering!.result!.kind, "change");
        assert.equal((await readFile(join(root, scenario + "-verification-count"), "utf8")).trim().split("\n").length, 2);
        if (scenario === "acceptance") {
          assert.equal(done.taskState.organization!.engineering!.acceptanceRevision, 2);
          assert.equal(done.taskState.organization!.engineering!.audit!.acceptanceRevision, 2);
          assert.equal((await readFile(join(root, scenario + "-implementations"), "utf8")).trim().split("\n").length, 1);
        }
        continue;
      }
      if (scenario === "change") {
        assert.equal(done.status, "paused", JSON.stringify(done.taskState));
        assert.match(done.taskState.pauseReason!, /review checkout differs/);
        assert.equal(done.taskState.organization?.engineering?.result,undefined);
        assert.equal(done.taskState.finalCommitSha,undefined);
        assert(!done.events.some(e => e.kind === "technical_result"));
        await daemon.close();
        daemon = await startDaemon(data, 0);
        const resumed = await api<RoomRecord>("/rooms/" + room.id + "/resume",202,"POST",{});
        assert.equal(resumed.status, "auditing", "Restoring an independent review must not report a new discussion");
        done = await settled(room.id);
        assert.equal(done.status,"idle",JSON.stringify(done.taskState));
        const engine = done.taskState.organization!.engineering!;
        assert.equal(engine.result?.kind, "change");
        assert(engine.result?.commit);
        assert(engine.result!.limitations.some(text => text.includes("No comparable")));
        assert(done.events.some(e => e.kind === "technical_result"));
        assert.equal(done.events.filter(e => e.kind === "test_result").length, 1);
        const sha = done.taskState.finalCommitSha;
        await daemon.close();
        daemon = await startDaemon(data, 0);
        done = await settled(room.id);
        assert.equal(done.status, "idle", JSON.stringify(done.taskState));
        assert.equal(done.taskState.finalCommitSha, sha);
        const records = new Store(join(data, "data.sqlite"));
        const events = allRoomEvents(records, room.id);
        records.close();
        assert.equal(events.filter(e => e.kind === "technical_result").length, 1);
        assert.equal(events.filter(e => e.kind === "commit_created").length, 1);
        assert.equal(events.filter(e => e.kind === "test_result").length, 1);
        const briefing = events.find(e => e.kind === "briefing");
        assert(briefing, "Astra acceptance must retain the briefing");
        assert.equal((briefing.payload as { authorRoleId?: string }).authorRoleId, roles.astra);
        assert.equal((await readFile(join(root, scenario + "-verification-count"), "utf8")).trim(), "verified");

        const path = "/rooms/" + room.id;
        const { review } = await api<{review:{id:string}}>(path + "/diffs?source=task",200);
        const note = await api<{id:string;revision:number}>(path + "/diff-review",201,"POST",{
          version:review.id, anchor:{path:"output.txt",side:"after",line:1}, body:"Recheck this candidate before editing",
        });
        await writeFile(join(root,"scene.json"),JSON.stringify({...scene,scenario:"diff-reception"}));
        await api(path + "/diff-review/dispatch",202,"POST",{version:review.id,notes:[{id:note.id,revision:note.revision}]});
        const checked = await settled(room.id);
        assert.equal(checked.status,"idle",checked.taskState.pauseReason);
        assert(checked.events.some(e => e.kind === "work_proposed" && e.contentText === "Rechecked the exact selected diff"));
        // A subsequent ordinary wave still sees the unmerged result, even without a new Diff dispatch.
        await api(path + "/messages",202,"POST",{text:"go",mode:"work"});
        const follow = await settled(room.id);
        assert.equal(follow.status,"paused",follow.taskState.pauseReason);
        assert.match(follow.taskState.pauseReason!, /重复提议已授权/);
        assert(!follow.taskState.organization?.engineering?.result, "A repeated proposal must not count as a result");
        assert(!follow.events.some(e => e.kind === "work_proposed" && e.contentText === "Rechecked the exact selected diff" &&
          (e.payload as {taskSourceEventId?:number}).taskSourceEventId === follow.taskState.taskSourceEventId),
          "An already authorized scope must not create a second proposal event");
        assert.equal(await readFile(join(done.taskState.worktreePath!,"output.txt"),"utf8"),"accepted output\n");
      } else {
        assert.equal(done.status, "idle", JSON.stringify(done.taskState));
        assert.equal(done.taskState.worktreePath, undefined);
        if (scenario === "proposal") {
          assert(done.events.some(e => e.kind === "work_proposed" && (e.payload as { taskSourceEventId?: number }).taskSourceEventId === source));
          assert.equal(done.taskState.organization?.engineering?.result, undefined);
        } else {
          assert.equal(done.taskState.organization?.engineering?.result?.kind, scenario);
          assert.deepEqual(done.taskState.organization?.engineering?.result?.evidenceEventIds, [source]);
        }
      }
      assert.equal(done.taskState.organization?.phase, "done");
      const briefing = done.events.find(e => e.kind === "briefing");
      assert(briefing, "Astra acceptance must retain the briefing");
      assert.equal((briefing.payload as { authorRoleId?: string }).authorRoleId, roles.astra);
    }
    const turns = (await readFile(join(root, "turns.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const reviewer = turns.find(({ tools }) => tools.includes("submit_audit"));
    const implementation = turns.find(({ handle, tools }) => handle === "astra" && tools.includes("assign_workers"));
    assert(reviewer && implementation && reviewer.sessionId !== implementation.sessionId && reviewer.cwd !== implementation.cwd);
    assert.equal(await readFile(join(repo, "output.txt"), "utf8").catch(() => undefined), undefined);
    const comparison = new Store(join(data,"data.sqlite"));
    try {
      const groups = comparison.workers.workerFeedback(workspace.id,roles.reviewer!).combinations ?? [];
      assert(groups.some(group => group.execution?.taskKind === "investigation" && group.nodes === 2));
      assert(groups.some(group => group.execution?.taskKind === "review" && group.nodes > 0));
      assert(!groups.some(group => group.execution?.taskKind === "implementation"));
    } finally { comparison.close(); }
    await assert.rejects(readFile(join(repo,"probe-marker")), {code:"ENOENT"});
    const change = turns.filter(t => t.scenario === "change");
    assert(!turns.some(t => t.handle === "neon"), "Astra closes directly without a Neon narration turn");
    const auditTurn = change.find(t => t.tools.includes("submit_audit"));
    const acceptanceTurn = change.find(t => t.tools.includes("accept_result"));
    assert(auditTurn && acceptanceTurn && auditTurn.cwd !== acceptanceTurn.cwd);
    await Promise.all([auditTurn,acceptanceTurn].map(async t => {
      assert.equal(t.mode,"edit");
      await assert.rejects(readFile(join(t.cwd,"output.txt")), {code:"ENOENT"});
    }));
    console.log("PASS V9 diagnosis/POC/proposal, source ownership, independent review, same-tree acceptance changes, concurrent edits, revision fuse, Astra direct closure with briefing, and result recovery after daemon restart");
  } finally {
    await daemon?.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--fixture") await fixture(process.argv[3]!, process.argv[4]!);
else await verify();
