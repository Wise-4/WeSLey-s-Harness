import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RoleProfile, WsEnvelope } from "../../packages/shared/src/index.js";
import { AcpClient, type AcpPermissionRequest, type AcpConfigOptionView } from "../../packages/server/src/acp/acp-client.js";
import { ProcessSupervisor, processTreeIsAlive } from "../../packages/server/src/process/process-supervisor.js";
import type {
  MemoryHit, PlanRecord, RoomEvent, RoomRecord, RoomRoleSessionRecord, WorkspaceRecord,
} from "../../packages/server/src/storage/store.js";

type RoomView = RoomRecord & {
  events: RoomEvent[];
  plan?: PlanRecord;
  sessions: RoomRoleSessionRecord[];
  pendingApprovals: Array<{ id: string; request: AcpPermissionRequest }>;
};

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const root = await mkdtemp(join(tmpdir(), "myharness-m1-"));
const repo = join(root, "dirty source");
const data = join(root, "state");
const daemonEntry = fileURLToPath(new URL("../../packages/server/src/index.ts", import.meta.url));
const codexManifest = require.resolve("@agentclientprotocol/codex-acp/package.json");
const { bin } = JSON.parse(await readFile(codexManifest, "utf8")) as { bin: { "codex-acp": string } };
const codex = { command: process.execPath, args: [join(dirname(codexManifest), bin["codex-acp"])] };
const agy = { command: process.env.MYHARNESS_AGY_EXECUTABLE ?? (process.platform === "win32" ? "agy.exe" : "agy"), args: ["acp"] };
const test = { command: process.execPath, args: ["test.mjs"] };
const controlledTest = { command: process.execPath, args: ["controlled-test.mjs"], timeoutMs: 180_000 };
const experimentMarker = "空表隔离实验结果 M1_EXPERIMENT_" + randomBytes(6).toString("hex");
const experiment = {
  command: process.execPath,
  args: ["-e", "const fs=require('node:fs'); fs.writeFileSync('experiment-only.txt','sandbox'); console.log(process.argv[1]);", experimentMarker],
};
const edit = "Edit export.mjs using your tools. Remove the error for an empty array so it returns an empty array. " +
  "Keep the existing mapping for all nonempty arrays. Only edit export.mjs. Do not commit or launch any commands other than an in-worktree edit/read. " +
  "The daemon runs the configured validation separately.";
const fix = edit + " If it is already fixed, confirm the code and finish.";
const baseline = 'export function exportEmptySheet(rows) {\n  if (rows.length === 0) throw new Error("empty table");\n  return rows.map((row) => row.name);\n}\n';
let daemon: ProcessSupervisor | undefined;
let url = "";
let diagnostics = "";
const sockets: WebSocket[] = [];

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await run("git", args, { cwd, windowsHide: true })).stdout.trimEnd();
}

async function launchDaemon(): Promise<void> {
  const running = new ProcessSupervisor(process.execPath, ["--import", "tsx", daemonEntry], {
    env: { ...process.env, MYHARNESS_DATA_DIR: data, MYHARNESS_PORT: "0" },
  });
  daemon = running;
  diagnostics = "";
  running.child.stderr.on("data", (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString("utf8")).slice(-6000);
  });
  const lines = createInterface({ input: running.child.stdout });
  try {
    const ready = new Promise<string>((resolve) => {
      lines.on("line", (line) => {
        const listening = /^myHarness listening (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
        if (listening) resolve(listening[1]!);
      });
    });
    url = await Promise.race([
      ready,
      running.closed.then((exit) => { throw new Error(`Daemon exited at startup: ${JSON.stringify(exit)}`); }),
      once(AbortSignal.timeout(20_000), "abort").then(() => { throw new Error("Daemon did not report its loopback address"); }),
    ]);
  } finally {
    lines.close();
    running.child.stdout.resume();
  }
}

async function request<T>(path: string, body?: unknown, expectedStatus?: number): Promise<T> {
  const response = await fetch(url + path, body === undefined
    ? { signal: AbortSignal.timeout(30_000) }
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const result = await response.text();
  assert(expectedStatus === undefined ? response.ok : response.status === expectedStatus, `${path}: HTTP ${response.status} ${result}`);
  return JSON.parse(result) as T;
}

const roomPath = (id: string) => "/api/rooms/" + id;
const getRoom = (id: string): Promise<RoomView> => request(roomPath(id));
const send = (id: string, body: unknown) => request(roomPath(id) + "/messages", body, 202);
const hasEvent = (room: RoomView, kind: RoomEvent["kind"]) => room.events.some((event) => event.kind === kind);

async function approveFixtureRequest(room: RoomView): Promise<void> {
  const approval = room.pendingApprovals[0];
  if (!approval) return;
  const { kind, name, locations, mcp } = approval.request.toolCall;
  const task = room.taskState.worktreePath;
  const onlyFixtureFile = task && (kind === "edit" || kind === "read") && locations?.length &&
    locations.every(({ path }) => resolve(task, path) === join(task, "export.mjs"));
  const knownTool = mcp?.server === "myharness-mcp"
    ? /^(?:run_experiment_in_sandbox|search_project_memory|get_memory_source)$/.test(mcp.tool)
    : /^mcp_myharness-mcp_(?:run_experiment_in_sandbox|search_project_memory|get_memory_source)$/.test(name ?? "");
  const allowed = (onlyFixtureFile || knownTool) && approval.request.options.some(({ kind }) => kind === "allow_once");
  await request(roomPath(room.id) + "/approvals/" + approval.id, { decision: allowed ? "allow" : "deny" }, 200);
}

async function waitForRoom(id: string, label: string, check: (room: RoomView) => boolean | Promise<boolean>): Promise<RoomView> {
  const deadline = Date.now() + 150_000;
  let room = await getRoom(id);
  while (!(await check(room))) {
    const waitingForReviewer = label === "precise interrupt" && room.taskState.pauseReason === "Writer interrupted by operator";
    if (room.status === "awaiting_approval" && room.pendingApprovals.length) await approveFixtureRequest(room);
    else if (room.status === "needs_check" || room.status === "awaiting_approval" || (room.status === "paused" && !waitingForReviewer)
      || Date.now() >= deadline) {
      const recent = room.events.slice(-4).map(({ kind, contentText }) => [kind, contentText?.slice(0, 500)]);
      throw new Error(`${label} blocked (${room.status}): ${room.taskState.pauseReason ?? ""} ${JSON.stringify(recent)}`);
    }
    await delay(300);
    room = await getRoom(id);
  }
  return room;
}

async function readFixturePids(task: string): Promise<number[] | undefined> {
  try {
    return JSON.parse(await readFile(join(task, ".fixture", "ready.json"), "utf8")) as number[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function awaitControlledTest(id: string): Promise<{ room: RoomView; task: string; pids: number[] }> {
  const room = await waitForRoom(id, "supervised test started", async ({ status, taskState }) =>
    status === "coding" && !!taskState.worktreePath && !!(await readFixturePids(taskState.worktreePath)),
  );
  const task = room.taskState.worktreePath!;
  const pids = (await readFixturePids(task))!;
  assert.equal(new Set(pids).size, 3);
  for (const pid of pids) assert.equal(process.kill(pid, 0), true);
  return { room, task, pids };
}

function assertExited(pids: number[]): void {
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

async function registerRole(
  handle: string, access: RoleProfile["defaultAccess"], launch: { command: string; args: string[] }, rolePrompt: string, model?: string,
): Promise<RoleProfile> {
  return request("/api/roles", {
    handle, displayName: handle.toUpperCase(), acpCommand: launch.command, acpArgs: launch.args,
    defaultAccess: access, rolePrompt, ...(model && { model }),
  }, 201);
}

async function subscribe(roomId: string): Promise<WsEnvelope[]> {
  const target = new URL("/ws?roomId=" + roomId, url);
  target.protocol = "ws:";
  const socket = new WebSocket(target);
  sockets.push(socket);
  const events: WsEnvelope[] = [];
  socket.addEventListener("message", ({ data: payload }) => events.push(JSON.parse(String(payload)) as WsEnvelope));
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("Daemon websocket failed to open")), { once: true });
    AbortSignal.timeout(5000).addEventListener("abort", () => reject(new Error("WebSocket startup timed out")), { once: true });
  });
  return events;
}

try {
  await mkdir(repo);
  await git(repo, "init", "--initial-branch=main", "--template=");
  await git(repo, "config", "user.name", "myHarness M1");
  await git(repo, "config", "user.email", "m1@example.invalid");
  await git(repo, "config", "core.autocrlf", "false");
  await writeFile(join(repo, ".gitignore"), ".fixture/\n");
  await writeFile(join(repo, "export.mjs"), baseline);
  await writeFile(join(repo, "note.txt"), "baseline note\n");
  await writeFile(join(repo, "test.mjs"), `
    import assert from "node:assert/strict";
    import { exportEmptySheet } from "./export.mjs";
    assert.deepEqual(exportEmptySheet([]), []);
    assert.deepEqual(exportEmptySheet([{ name: "row" }]), ["row"]);
    console.log("M1_FIXTURE_TEST_OK");
  `);
  await writeFile(join(repo, "controlled-test.mjs"), `
    import { spawn } from "node:child_process";
    import { once } from "node:events";
    import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { createInterface } from "node:readline";
    const control = ".fixture";
    if (existsSync(join(control, "allow"))) {
      await import("./test.mjs");
    } else {
      const child = spawn(process.execPath, ["-e",
        "const {spawn}=require('node:child_process'); const grandchild=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); console.log(JSON.stringify([process.pid,grandchild.pid])); setInterval(()=>{},1000);"
      ], { stdio: ["ignore", "pipe", "inherit"] });
      const reader = createInterface({input:child.stdout});
      const [line] = await once(reader, "line");
      reader.close();
      mkdirSync(control, {recursive:true});
      writeFileSync(join(control, "tmp"), JSON.stringify([process.pid,...JSON.parse(line)]));
      renameSync(join(control, "tmp"), join(control, "ready.json"));
      setInterval(()=>{},1000);
    }
  `);
  await git(repo, "add", "--all");
  await git(repo, "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${root}`, "commit", "-m", "Fixture");
  const baseCommit = await git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "note.txt"), "human staged note\n");
  await git(repo, "add", "--", "note.txt");
  await writeFile(join(repo, "export.mjs"), baseline + "// human unstaged note\n");
  await writeFile(join(repo, "untracked.txt"), "human untracked note\n");
  const dirtyStatus = await git(repo, "status", "--porcelain");

  const discovery = new AcpClient({ ...codex, cwd: repo });
  let selected: string;
  let fallback: string;
  try {
    await discovery.start();
    const { configOptions } = await discovery.createOrLoadSession({ cwd: repo, rolePrompt: "M1 model option discovery" });
    const models = configOptions.find(({ key }) => key === "model");
    assert(models && typeof models.currentValue === "string", "Codex must expose the active model");
    selected = models.currentValue;
    const valid = models.options.map(({ value }) => value).filter((value): value is string => typeof value === "string" && value !== selected);
    const choice = process.env.MYHARNESS_M1_OVERRIDE_MODEL
      ?? valid.find((model) => /^gpt-.*mini/i.test(model))
      ?? valid.find((model) => /^gpt-/i.test(model))
      ?? valid[0];
    assert(choice && valid.includes(choice), "M1 requires a second Codex model ID advertised by the adapter");
    fallback = choice;
  } finally {
    assert((await discovery.forceKillTree()).verifiedExited, "Codex discovery process must exit");
  }

  await launchDaemon();
  const author = await registerRole("cc", "code", codex, "Implement requested changes in the isolated task worktree. Follow text and use tools to edit.", selected);
  const investigator = await registerRole("bb", "discuss", agy, "Investigate only. Use the named myharness-mcp tool when explicitly requested and report its real result.");
  const auditor = await registerRole("dd", "audit", codex,
    "Independent auditor. Inspect the actual diff and configured validation evidence. Follow the controller's required verdict format exactly.", selected);
  const ws = await request<WorkspaceRecord>("/api/workspaces", { name: "M1 fixture", repoRoot: repo }, 201);
  const workspace = "/api/workspaces/" + ws.id;
  const newRoom = (title: string) => request<RoomRecord>(workspace + "/rooms", { title }, 201);

  const first = await newRoom("Direct fix and precise interrupt");
  const stream = await subscribe(first.id);
  await send(first.id, {
    text: "@cc Fix the empty-table bug. " + edit + " Only on the first turn after saving the edit, keep this same prompt active by writing the numbers 1 through 400 in your response, " +
      "one on each line. Start immediately after saving. This checks the live stream and cancellation. Skip that sample when continuing.",
    auditHandle: auditor.handle, test, experiment,
  });
  const writer = await waitForRoom(first.id, "live writing turn with a saved edit", async (room) => {
    const task = room.taskState.worktreePath;
    const answered = room.events.some(({ kind, actorId }) => kind === "agent_message" && actorId === author.id);
    return room.status === "coding" && !!task && !answered && !!room.taskState.ownedProcessIds?.some(processTreeIsAlive) &&
      (await readFile(join(task, "export.mjs"), "utf8")) !== baseline;
  });
  const task = writer.taskState.worktreePath!;
  const writerPids = writer.taskState.ownedProcessIds!;
  const edited = await readFile(join(task, "export.mjs"), "utf8");
  assert(hasEvent(writer, "direct_start"));
  await send(first.id, {
    text: "@bb 你看看这个做法是不是太复杂了？ Check the 空表 issue now. Call myharness-mcp run_experiment_in_sandbox exactly once; " +
      "use description 空表隔离实验, omit command and use the operator-approved argv. Report the actual experiment output.",
    experiment,
  });
  const paused = await waitForRoom(first.id, "precise interrupt", (room) => room.status === "paused" && hasEvent(room, "experiment_result") &&
    room.events.some(({ kind, actorId }) => kind === "agent_message" && actorId === investigator.id));
  assert(paused.taskState.mandateEpoch > writer.taskState.mandateEpoch);
  const cancelled = paused.events.find(({ kind, actorId, mandateEpoch }) =>
    kind === "agent_message" && actorId === author.id && mandateEpoch === writer.taskState.mandateEpoch);
  assert.equal((cancelled?.payload as { stopReason?: string } | undefined)?.stopReason, "cancelled");
  assert.equal(await readFile(join(task, "export.mjs"), "utf8"), edited);
  assert.equal(await git(task, "rev-parse", "HEAD"), baseCommit);
  assert(!writerPids.some(processTreeIsAlive));
  await assert.rejects(readFile(join(task, "experiment-only.txt")), { code: "ENOENT" });
  const result = paused.events.find((event) => event.kind === "experiment_result");
  assert(result && JSON.stringify(result).includes(experimentMarker));
  await request(roomPath(first.id) + `/roles/${author.id}/override`, { model: fallback }, 200);
  assert.equal((await getRoom(first.id)).status, "paused");
  await send(first.id, { text: "继续" });
  const delivered = await waitForRoom(first.id, "audited local delivery", (room) => room.status === "idle" && !!room.taskState.finalCommitSha);
  assert.equal(delivered.taskState.lastTestExitCode, 0);
  assert.equal(delivered.taskState.lastAuditedTreeSha, await git(task, "rev-parse", "HEAD^{tree}"));
  assert.equal(delivered.taskState.finalCommitSha, await git(task, "rev-parse", "HEAD"));
  assert.equal(await git(task, "diff", "--name-only", baseCommit, "HEAD"), "export.mjs");
  assert.equal(await git(task, "status", "--porcelain"), "");
  assert(hasEvent(delivered, "audit_verdict"));
  assert(hasEvent(delivered, "model_switched"));
  const switchedTurn = delivered.events.findLast(({ kind, actorId }) => kind === "agent_message" && actorId === author.id);
  const switchedOptions = (switchedTurn?.payload as { configOptions?: AcpConfigOptionView[] } | undefined)?.configOptions;
  assert.equal(switchedOptions?.find(({ key }) => key === "model")?.currentValue, fallback);
  assert.equal(delivered.sessions.find(({ roleId }) => roleId === author.id)?.override?.model, fallback);
  assert.equal((await request<RoleProfile[]>("/api/roles")).find(({ id }) => id === author.id)?.model, selected);
  assert(stream.some(({ type }) => type === "agent.chunk"));
  console.log(`M1 direct: cancelled an active prompt while retaining its edit, verified isolated experiment, switched ${selected} → ${fallback}, audited ${delivered.taskState.finalCommitSha}`);

  const stopRoom = await newRoom("Stop and revert");
  await send(stopRoom.id, { text: "@cc " + fix, intent: "start", roleHandle: author.handle, auditHandle: auditor.handle, test: controlledTest });
  const stopping = await awaitControlledTest(stopRoom.id);
  await request(roomPath(stopRoom.id) + "/stop", {}, 200);
  const stopped = await waitForRoom(stopRoom.id, "explicit stop", (room) => room.status === "paused" && !!room.taskState.stoppedSnapshot);
  assert(stopped.taskState.mandateEpoch > stopping.room.taskState.mandateEpoch);
  assertExited(stopping.pids);
  const preManual = await readFile(join(stopping.task, "export.mjs"), "utf8");
  await writeFile(join(stopping.task, "export.mjs"), preManual + "// manual after Stop\n");
  const expected = stopped.taskState.stoppedSnapshot;
  await request(roomPath(stopRoom.id) + "/revert-turn", { expected }, 409);
  assert.match(await readFile(join(stopping.task, "export.mjs"), "utf8"), /manual after Stop/);
  await writeFile(join(stopping.task, "export.mjs"), preManual);
  await request(roomPath(stopRoom.id) + "/revert-turn", { expected }, 200);
  assert.equal(await readFile(join(stopping.task, "export.mjs"), "utf8"), baseline);
  console.log("M1 Stop: three real PIDs exited and stopped-snapshot CAS rejected then restored planned rollback");

  const knowledge = await newRoom("Retrieve prior project memory and adopt plan");
  const hits = await request<MemoryHit[]>(workspace + "/memory?query=" + encodeURIComponent("空表"));
  const match = hits.find(({ sourceEventId }) => sourceEventId === result.id);
  assert(match && match.roomId === first.id);
  const original = await request<RoomEvent>(workspace + "/events/" + match.sourceEventId);
  assert.equal(original.id, result.id);
  await send(knowledge.id, {
    text: "@cc In this read-only turn use the configured myharness-mcp tools only. Call search_project_memory with 空表, " +
      "then call get_memory_source with the source event ID for the prior 空表隔离实验. Do not use any shell, command, URL, or file tools. " +
      "Quote the entire experiment output line including its identifier verbatim, then propose a short plan to fix export.mjs by removing the error on an empty array while retaining nonempty mapping.",
    intent: "discuss", roleHandle: author.handle,
  });
  const planned = await waitForRoom(knowledge.id, "cross-room memory and plan", (room) =>
    room.status === "idle" && room.events.some((event) =>
      event.kind === "agent_message" && event.actorId === author.id && event.contentText?.includes(experimentMarker)));
  const planSource = planned.events.findLast((event) => event.kind === "agent_message" && event.actorId === author.id);
  assert(planSource);
  assert((planSource.payload as { memorySources?: MemoryHit[] }).memorySources?.some(({ sourceEventId }) => sourceEventId === result.id));
  await request(roomPath(knowledge.id) + "/plans/adopt", {
    sourceEventId: planSource.id, roleHandle: author.handle, auditHandle: auditor.handle, test,
    constraints: ["Only update export.mjs and keep nonempty behavior"],
  }, 202);
  const approved = await waitForRoom(knowledge.id, "adopted Plan v1 execution", (room) => room.status === "idle" && !!room.taskState.finalCommitSha);
  assert.equal(approved.taskState.activePlanVersion, 1);
  assert.equal(approved.plan?.sourceEventId, planSource.id);
  assert.equal(approved.taskState.lastTestExitCode, 0);
  assert.equal(approved.sessions.find(({ roleId }) => roleId === author.id)?.override?.model, undefined);
  console.log("M1 memory and plan: new room retrieved a prior experiment with original source and delivered under Plan v1");

  await rm(join(stopping.task, ".fixture", "ready.json"));
  await send(stopRoom.id, { text: "继续" });
  const beforeCrash = await awaitControlledTest(stopRoom.id);
  const owned = beforeCrash.room.taskState.ownedProcessIds;
  assert(owned?.length && owned.every(processTreeIsAlive), "Active supervised test owner must be persisted before daemon crash");
  const partial = await readFile(join(beforeCrash.task, "export.mjs"), "utf8");
  assert(daemon);
  assert(daemon.child.kill("SIGKILL"));
  await daemon.closed;
  daemon = undefined;
  await launchDaemon();
  const recovered = await getRoom(stopRoom.id);
  assert.equal(recovered.status, "interrupted_on_restart");
  assert(recovered.taskState.mandateEpoch > beforeCrash.room.taskState.mandateEpoch);
  assert(hasEvent(recovered, "restart_detected"));
  const deadline = Date.now() + 5000;
  while (owned.some(processTreeIsAlive) && Date.now() < deadline) await delay(50);
  assert(!owned.some(processTreeIsAlive), "Watchdog process groups must exit after daemon crash");
  assertExited(beforeCrash.pids);
  await delay(1000);
  assert.equal((await getRoom(stopRoom.id)).status, "interrupted_on_restart");
  assert.equal(await readFile(join(beforeCrash.task, "export.mjs"), "utf8"), partial);
  assert.equal((await getRoom(first.id)).taskState.finalCommitSha, delivered.taskState.finalCommitSha);
  assert.equal(await git(repo, "status", "--porcelain"), dirtyStatus);
  assert.equal(await git(repo, "rev-parse", "HEAD"), baseCommit);
  assert.equal(await readFile(join(repo, "export.mjs"), "utf8"), baseline + "// human unstaged note\n");
  assert.equal(await readFile(join(repo, "note.txt"), "utf8"), "human staged note\n");
  assert.equal(await readFile(join(repo, "untracked.txt"), "utf8"), "human untracked note\n");
  console.log("M1 restart: crashed during a supervised test, confirmed process-tree exit, preserved partial work and waited for explicit continuation");
} catch (error) {
  if (diagnostics) process.stderr.write(diagnostics);
  throw error;
} finally {
  for (const socket of sockets) socket.close();
  try {
    if (daemon) {
      daemon.child.kill("SIGTERM");
      const closed = await Promise.race([daemon.closed.then(() => true), delay(6000, false, { ref: false })]);
      if (!closed) await daemon.terminate();
    }
  } finally {
    if (process.env.MYHARNESS_M1_KEEP_FIXTURE === "1") console.log("M1 fixture retained at " + root);
    else await rm(root, { force: true, recursive: true });
  }
}
