import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RoleProfile, WsEnvelope } from "../../packages/shared/src/index.js";
import { ProcessSupervisor } from "../../packages/server/src/process/process-supervisor.js";
import type { MemoryHit, RoomEvent, RoomRecord, WorkspaceRecord } from "../../packages/server/src/storage/store.js";

type RoomView = RoomRecord & {
  events: RoomEvent[];
  pendingApprovals: unknown[];
  liveTurns: Array<{ roleId: string }>;
};
type Frame = WsEnvelope<{ roleId?: string; channel?: string; delta?: string; kind?: string; actorId?: string }>;
type Audit = { pass: boolean; tree: string; testExitCode?: number; issueKey?: string };

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const codexManifest = require.resolve("@agentclientprotocol/codex-acp/package.json");
const { bin } = JSON.parse(await readFile(codexManifest, "utf8")) as { bin: { "codex-acp": string } };
const codex = { command: process.execPath, args: [join(dirname(codexManifest), bin["codex-acp"])] };
const agy = { command: process.env.MYHARNESS_AGY_EXECUTABLE ?? (process.platform === "win32" ? "agy.exe" : "agy"), args: ["acp"] };
const root = await mkdtemp(join(tmpdir(), "myharness-m3-"));
const repo = join(root, "source repo");
const entry = fileURLToPath(new URL("../../packages/server/src/index.ts", import.meta.url));
const test = { command: process.execPath, args: ["--test"], timeoutMs: 20_000 };
const experimentReceipt = "空表实验原话 M3_EXPERIMENT_" + randomBytes(6).toString("hex");
const auditReceipt = "空表审计原话 M3_AUDIT_" + randomBytes(6).toString("hex");
const stalledMarker = "M3_NO_CHANGES_ACCEPTANCE";
const stopMarker = "M3_STOP_AFTER_QUEUE";
const regression = "empty-regression.test.mjs";
const baseline =
  'export function exportEmptySheet(rows) {\n  if (!rows.length) throw new Error("empty table");\n  return rows.map((row) => row.name);\n}\n';
const investigation = "Call only myharness-mcp run_experiment_in_sandbox exactly once with description 空表隔离核验 and " +
  'command {"command":"git","args":["show","HEAD:experiment.txt"]}. This is a read-only Git experiment. ' +
  "Do not execute it yourself with shell tools and do not read files any other way. Reply with the final output line, then finish.";
const initialEdit = "Use an actual edit tool in the task worktree to remove the empty-array exception in export.mjs; " +
  "preserve rows.map(row => row.name). In the first write round, edit ONLY export.mjs and leave the regression test absent on purpose. " +
  "The controller runs Node tests and invokes the auditor. After the auditor requests the missing regression, add it. " +
  "Do not stage, commit, or run commands for tests yourself.";
let daemon: ProcessSupervisor | undefined;
let url = "";
let diagnostics = "";
const sockets: WebSocket[] = [];

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
}

async function launchDaemon() {
  const running = new ProcessSupervisor(process.execPath, ["--import", "tsx", entry], {
    env: { ...process.env, MYHARNESS_DATA_DIR: join(root, "state"), MYHARNESS_PORT: "0" },
  });
  daemon = running;
  running.child.stderr.on("data", (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString("utf8")).slice(-6000);
  });
  const lines = createInterface({ input: running.child.stdout });
  try {
    url = await Promise.race([
      new Promise<string>((resolve) => {
        lines.on("line", (line) => {
          const listening = /^myHarness listening (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
          if (listening) resolve(listening[1]!);
        });
      }),
      running.closed.then((exit) => { throw new Error(`Daemon exited at startup: ${JSON.stringify(exit)}`); }),
      once(AbortSignal.timeout(20_000), "abort").then(() => { throw new Error("Daemon did not report a loopback address"); }),
    ]);
  } finally {
    lines.close();
    running.child.stdout.resume();
  }
}

async function request<T>(path: string, body?: unknown, expectedStatus?: number): Promise<T> {
  const signal = AbortSignal.timeout(30_000);
  const response = await fetch(url + path, body === undefined ? { signal } : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  const result = await response.text();
  assert(expectedStatus === undefined ? response.ok : response.status === expectedStatus, `${path}: HTTP ${response.status} ${result}`);
  return JSON.parse(result) as T;
}

const roomPath = (id: string) => "/api/rooms/" + id;
const getRoom = (id: string) => request<RoomView>(roomPath(id) + "?diff=0");
const send = (id: string, body: unknown) => request<RoomEvent>(roomPath(id) + "/messages", body, 202);
const eventOf = (room: RoomView, kind: RoomEvent["kind"], role: RoleProfile) =>
  room.events.find((event) => event.kind === kind && event.actorId === role.id);
const audits = (room: RoomView) => room.events.filter(({ kind }) => kind === "audit_verdict");

async function waitRoom(id: string, label: string, check: (room: RoomView) => boolean, timeoutMs = 300_000): Promise<RoomView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const room = await getRoom(id);
    if (room.pendingApprovals.length) {
      throw new Error(`${label} unexpectedly requested approval: ${JSON.stringify(room.pendingApprovals[0]).slice(0, 1400)}`);
    }
    if (check(room)) return room;
    if (["paused", "needs_check", "awaiting_approval"].includes(room.status) || Date.now() >= deadline) {
      const recent = room.events.slice(-6).map(({ kind, contentText }) => [kind, contentText?.slice(0, 500)]);
      throw new Error(`${label} blocked (${room.status}): ${room.taskState.pauseReason ?? ""} ${JSON.stringify(recent)}`);
    }
    await delay(250);
  }
}

async function subscribe(roomId: string, onFrame?: (frame: Frame) => void) {
  const target = new URL("/ws?roomId=" + roomId, url);
  target.protocol = "ws:";
  const socket = new WebSocket(target);
  sockets.push(socket);
  const frames: Frame[] = [];
  socket.addEventListener("message", ({ data }) => {
    const frame = JSON.parse(String(data)) as Frame;
    frames.push(frame);
    onFrame?.(frame);
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("Daemon websocket failed to open")), { once: true });
    AbortSignal.timeout(5000).addEventListener("abort", () => reject(new Error("WebSocket startup timed out")), { once: true });
  });
  return frames;
}

function registerRole(handle: string, launch: typeof agy, rolePrompt: string, defaultAccess?: RoleProfile["defaultAccess"]) {
  return request<RoleProfile>("/api/roles", {
    handle, displayName: handle.toUpperCase(), acpCommand: launch.command, acpArgs: launch.args,
    rolePrompt, defaultAccess,
  }, 201);
}

async function initializeRepo(path: string) {
  await mkdir(path);
  await git(path, "init", "--initial-branch=main", "--template=");
  await git(path, "config", "user.name", "myHarness M3");
  await git(path, "config", "user.email", "m3@example.invalid");
  await git(path, "config", "core.autocrlf", "false");
}

async function commitFixture(path: string) {
  await git(path, "add", "--all");
  await git(path, "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${root}`, "commit", "-m", "Fixture base");
  return git(path, "rev-parse", "HEAD");
}

try {
  await initializeRepo(repo);
  await writeFile(join(repo, "export.mjs"), baseline);
  await writeFile(join(repo, "export.test.mjs"), [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'import { exportEmptySheet } from "./export.mjs";',
    'test("keeps nonempty names", () => assert.deepEqual(exportEmptySheet([{name:"row"}]), ["row"]));',
    "",
  ].join("\n"));
  await writeFile(join(repo, "experiment.txt"), "这是提交中的只读实验资料。".repeat(32) + "\n" + experimentReceipt + "\n");
  const base = await commitFixture(repo);
  await writeFile(join(repo, "export.mjs"), baseline + "// human unstaged note\n");
  await writeFile(join(repo, "untracked.txt"), "human untracked file\n");
  const dirty = await git(repo, "status", "--porcelain");
  await launchDaemon();

  const aa = await registerRole("aa", agy,
    "You are the commander. The operator defines which role to invite next. Each handoff is one invocation of the provided propose_handoff MCP tool. " +
    "Call the tool instead of describing a handoff in text. Apart from the explicitly requested handoff, do not run tools or modify any file.");
  const bb = await registerRole("bb", agy, "You are the read-only investigator. Use only the requested myharness-mcp tool and report its exact result.");
  const cc = await registerRole("cc", codex,
    "You are the implementer when assigned code and the investigator when assigned a read-only question. " +
    `If the room mandate contains ${stalledMarker}, never edit any file on any round, including after audit, and say NO_CHANGES. ` +
    `In the normal task, only after the auditor actually reports AUDIT_MISSING in the room, add ${regression} using node:test ` +
    "and assert.deepEqual(exportEmptySheet([]), []). Do not commit. The daemon runs the official tests.", "code");
  const dd = await registerRole("dd", codex,
    "You are an independent auditor. Use only the actual Git patch and test evidence that the controller supplies. Do not run tools. " +
    `If the room mandate contains ${stalledMarker}, or if the actual changed-file list does not include ${regression}, ` +
    `end with exactly AUDIT_MISSING: regression | 空表必须有 ${regression}. A passing baseline test does not satisfy this requirement. ` +
    `If the changed list contains the genuine empty-array test, it tests the real exported function, and the test exit code is 0, ` +
    `write the exact evidence line ${auditReceipt} and finish with AUDIT_PASS on its own line.`, "audit");

  const registered = await request<WorkspaceRecord>("/api/workspaces", { name: "M3 ACP fixture", repoRoot: repo }, 201);
  const workspace = "/api/workspaces/" + registered.id;
  const newRoom = (title: string) => request<RoomRecord>(workspace + "/rooms", { title }, 201);

  const first = await newRoom("Commander, experiment, repair and audit");
  const mainStream = await subscribe(first.id);
  await send(first.id, {
    text: "@aa 拉着 @bb 商量完，安排 @cc 改、@dd 查，最后你汇总给我。Fix exportEmptySheet to return [] on empty input. " +
      "On the first discussion turn immediately call propose_handoff with target_handle bb. Its task_summary must say: " + investigation + " " +
      "After BB reports, call propose_handoff with target_handle cc once to implement. Its task_summary must say: " + initialEdit + " " +
      "Never start the writer in the first turn. When control returns after the final audit and commit, summarize the actual result without more tools. " +
      `The independent audit requires a real empty-array regression in ${regression}.`,
    test, planApproval: "delegated",
  });
  const delivered = await waitRoom(first.id, "commander delivery", (room) => {
    const commit = eventOf(room, "commit_created", cc);
    return room.status === "idle" && !!commit && room.events.some(({ kind, actorId, seq }) =>
      kind === "agent_message" && actorId === aa.id && seq > commit.seq);
  });
  const experiment = eventOf(delivered, "experiment_result", bb);
  assert(experiment);
  const execution = experiment.payload as { code: number; output: string; command: { command: string; args: string[] } };
  assert.equal(execution.code, 0);
  assert.deepEqual(execution.command, { command: "git", args: ["show", "HEAD:experiment.txt"] });
  assert.equal(execution.output.trimEnd().split(/\r?\n/).at(-1), experimentReceipt);
  const handoffs = delivered.events.filter(({ kind }) => kind === "handoff_queued");
  const queues = (from: RoleProfile, to: RoleProfile) => handoffs.filter(({ actorId, payload }) =>
    actorId === from.id && (payload as { targetRoleId?: string }).targetRoleId === to.id);
  const [scout] = queues(aa, bb);
  const [implement] = queues(aa, cc);
  assert(scout && implement);
  const firstTurn = eventOf(delivered, "agent_message", aa);
  assert(firstTurn && scout.seq < firstTurn.seq && firstTurn.seq < experiment.seq && experiment.seq < implement.seq);
  assert(mainStream.some(({ type, payload }) => type === "agent.chunk" && payload.channel === "text" && !!payload.delta));

  const [missed, passed] = audits(delivered);
  assert.equal(audits(delivered).length, 2);
  assert(missed && passed && missed.actorId === dd.id && passed.actorId === dd.id);
  const miss = missed.payload as Audit;
  const pass = passed.payload as Audit;
  assert.equal(miss.pass, false);
  assert.equal(miss.issueKey, "regression");
  assert.match(missed.contentText ?? "", /AUDIT_MISSING:\s*regression\s*\|/i);
  assert.equal(pass.pass, true);
  assert.equal(pass.testExitCode, 0);
  assert(passed.contentText?.includes(auditReceipt));
  const commit = eventOf(delivered, "commit_created", cc);
  assert(commit && experiment.seq < missed.seq && missed.seq < passed.seq && passed.seq < commit.seq);
  const [repair] = queues(dd, cc);
  const [review, reReview] = queues(cc, dd);
  assert(review && repair && reReview);
  assert(implement.seq < review.seq && review.seq < missed.seq && missed.seq < repair.seq && repair.seq < reReview.seq && reReview.seq < passed.seq);
  assert(delivered.events.some(({ kind, actorId, seq }) =>
    kind === "agent_message" && actorId === cc.id && missed.seq < seq && seq < passed.seq));
  const task = delivered.taskState.worktreePath!;
  const sha = delivered.taskState.finalCommitSha!;
  assert.equal(await git(task, "rev-parse", "HEAD"), sha);
  assert.equal(await git(task, "rev-parse", "HEAD^{tree}"), pass.tree);
  assert.equal(await git(task, "rev-list", "--count", `${base}..HEAD`), "1");
  assert.equal(await git(task, "diff", "--name-only", base, miss.tree), "export.mjs");
  assert.deepEqual((await git(task, "diff", "--name-only", base, sha)).split("\n").sort(), [regression, "export.mjs"].sort());
  assert.equal(await git(task, "status", "--porcelain"), "");
  assert.equal(await git(repo, "status", "--porcelain"), dirty);
  assert.equal(await readFile(join(repo, "export.mjs"), "utf8"), baseline + "// human unstaged note\n");
  console.log(`M3 commander: BB Git experiment ${experiment.id}, DD missing regression → CC repair → DD pass, clean audited commit ${sha} and AA summary`);

  const memory = await newRoom("Read original experiment and audit in another room");
  const query = "空表";
  const hitPath = "/memory?query=" + encodeURIComponent(query);
  const hits = await request<MemoryHit[]>(workspace + hitPath);
  const expectedSources = [experiment, passed];
  for (const original of expectedSources) {
    const hit = hits.find(({ sourceEventId }) => sourceEventId === original.id);
    assert.equal(hit?.roomId, first.id);
    const opened = await request<RoomEvent>(workspace + "/events/" + original.id);
    assert.deepEqual(opened, original);
  }
  assert(!hits.find(({ sourceEventId }) => sourceEventId === experiment.id)?.snippet.includes(experimentReceipt));
  await send(memory.id, {
    text: "@cc Use only myharness-mcp. Call search_project_memory with the exact query 空表. " +
      "Find the actual prior 空表隔离核验 experiment and successful audit. For each call get_memory_source with its ID. " +
      "Copy the two original evidence lines exactly (the last experiment output line and the final passed audit evidence line), " +
      "then report both original room and event IDs. Do not use shell, commands, URLs or file tools.",
  });
  const recalled = await waitRoom(memory.id, "real Codex cross-room retrieval", (room) =>
    room.status === "idle" && !!eventOf(room, "agent_message", cc));
  const answer = eventOf(recalled, "agent_message", cc)!;
  assert(answer.contentText?.includes(experimentReceipt));
  assert(answer.contentText?.includes(auditReceipt));
  assert.deepEqual(recalled.events.filter(({ kind }) => kind === "agent_message").map(({ actorId }) => actorId), [cc.id]);
  const { memorySources } = answer.payload as { memorySources: MemoryHit[] };
  assert(expectedSources.every(({ id }) => memorySources.some((hit) => hit.roomId === first.id && hit.sourceEventId === id)));
  // The experiment nonce is past the search snippet. Quoting it requires the original source.
  console.log(`M3 memory: @cc retrieved the original experiment and audit for 空表 in ${first.id} (events ${experiment.id}, ${passed.id})`);

  const otherRepo = join(root, "separate workspace");
  await initializeRepo(otherRepo);
  await writeFile(join(otherRepo, "README.md"), "Independent workspace\n");
  await commitFixture(otherRepo);
  const other = await request<WorkspaceRecord>("/api/workspaces", { name: "M3 separate scope", repoRoot: otherRepo }, 201);
  assert.deepEqual(await request("/api/workspaces/" + other.id + hitPath), []);
  await request("/api/workspaces/" + other.id + "/events/" + experiment.id, undefined, 404);

  const stalled = await newRoom("Same missing item with no code changes");
  await send(stalled.id, {
    text: `@cc Fix the fixture workflow as a no-progress test. ${stalledMarker}: do not change any file during any turn, including after audit. ` +
      "Always report NO_CHANGES and let the separate auditor report the missing regression.",
    auditHandle: dd.handle, test,
  });
  const waiting = await waitRoom(stalled.id, "same issue stall", (room) => room.status === "awaiting_approval");
  assert.equal(waiting.taskState.consecutiveStallCount, 2);
  assert.equal(audits(waiting).length, 2);
  assert(audits(waiting).every(({ actorId, contentText, payload }) => actorId === dd.id &&
    /AUDIT_MISSING:\s*regression\s*\|/i.test(contentText ?? "") && !(payload as Audit).pass &&
    (payload as Audit).issueKey === "regression"));
  assert.equal(new Set(audits(waiting).map(({ payload }) => (payload as Audit).tree)).size, 1);
  assert(!waiting.taskState.finalCommitSha);
  const stalledPath = waiting.taskState.worktreePath!;
  assert.equal(await git(stalledPath, "rev-parse", "HEAD"), base);
  assert.equal(await git(stalledPath, "status", "--porcelain"), "");
  console.log("M3 fuse: two same regression findings on identical trees, no commit, waiting for operator");

  const stopping = await newRoom("Revoke a queued handoff before dispatch");
  let stopped: Promise<{ before: RoomView; after: RoomView }> | undefined;
  const frames = await subscribe(stopping.id, (frame) => {
    if (frame.type !== "event.appended" || frame.payload?.kind !== "handoff_queued" || frame.payload.actorId !== aa.id || stopped) return;
    stopped = (async () => {
      const before = await getRoom(stopping.id);
      const after = await request<RoomView>(roomPath(stopping.id) + "/stop", {}, 200);
      return { before, after };
    })();
    void stopped.catch(() => {});
  });
  await send(stopping.id, {
    text: `@aa 可以，你指挥 @bb 去搞吧，最后你汇总给我。${stopMarker}. ` +
      "Immediately call myharness-mcp propose_handoff with target_handle bb and task_summary 'Read-only review'. " +
      "After the tool returns queued=true, keep this same prompt active: output the numbers 1 to 400, one per line. " +
      "Do not finish the turn before starting those lines. Do not call any other tool.",
  });
  const stopDeadline = Date.now() + 90_000;
  while (!stopped && Date.now() < stopDeadline) {
    const pending = await getRoom(stopping.id);
    if (stopped) break;
    assert(!pending.pendingApprovals.length, JSON.stringify(pending.pendingApprovals[0]));
    assert(!["paused", "needs_check", "awaiting_approval"].includes(pending.status), pending.taskState.pauseReason);
    await delay(250);
  }
  assert(stopped, "Expected a real ACP tool to queue the handoff before Stop");
  const { before, after } = await stopped;
  const queued = eventOf(before, "handoff_queued", aa);
  assert(queued);
  assert(!eventOf(before, "agent_message", aa), "Stop must interrupt the original ACP prompt before it finishes");
  assert(before.liveTurns.some(({ roleId }) => roleId === aa.id));
  assert(after.taskState.mandateEpoch > queued.mandateEpoch);
  assert.equal(after.status, "paused");
  await delay(600);
  const revoked = await getRoom(stopping.id);
  assert.equal(revoked.status, "paused");
  assert(!revoked.events.some(({ actorId }) => actorId === bb.id), "Revoked target must never run");
  assert(!frames.some(({ type, payload }) => type === "agent.chunk" && payload.roleId === bb.id));
  assert(!revoked.taskState.finalCommitSha);
  console.log(`M3 Stop: live AA queued handoff ${queued.id}, Stop revoked epoch ${queued.mandateEpoch}, and BB was never dispatched`);
} catch (error) {
  if (diagnostics) process.stderr.write(diagnostics);
  throw error;
} finally {
  for (const socket of sockets) socket.close();
  try {
    if (daemon) {
      daemon.child.kill("SIGTERM");
      const exited = await Promise.race([daemon.closed.then(() => true), delay(6000, false, { ref: false })]);
      if (!exited) await daemon.terminate();
    }
  } finally {
    if (process.env.MYHARNESS_M3_KEEP_FIXTURE === "1") console.log("M3 fixture retained at " + root);
    else await rm(root, { recursive: true, force: true });
  }
}
