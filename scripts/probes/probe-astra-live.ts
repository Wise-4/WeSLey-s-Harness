import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { RoleProfile } from "../../packages/shared/src/index.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomEvent, type RoomRecord } from "../../packages/server/src/storage/store.js";

const run = promisify(execFile);
const timeoutMs = Number(process.env.MYHARNESS_LIVE_TIMEOUT_MS ?? 300_000);
const sourceDb = process.env.MYHARNESS_LIVE_ROLES_DB ?? join(homedir(), ".myharness", "data.sqlite");

export type RegisteredRole = {
  handle: string; command: string; args: string[];
  model?: string; effort?: string; speedTier?: "standard" | "fast";
};
type EventPayload = {
  requestEventId?: number; taskSourceEventId?: number; stopReason?: string; sideDiscussion?: boolean;
  contextDelivery?: { throughEventId: number; eventIds: number[]; access?: string; tier?: string };
  configOptions?: Array<{ id: string; category?: string; currentValue: string | boolean }>;
};
type LiveRoom = RoomRecord & {
  hasActiveJob: boolean; activeRoleIds: string[]; events: RoomEvent[];
  liveTurns: Array<{ turnId: string; roleId: string; requestEventId?: number }>;
};

export function registered(handle: string): RegisteredRole {
  const db = new DatabaseSync(sourceDb, { readOnly: true });
  try {
    const row = db.prepare("SELECT handle, acp_command AS command, acp_args_json AS args, model, effort, speed_tier AS speedTier FROM roles WHERE handle = ?").get(handle) as
      { handle: string; command: string; args: string; model: string | null; effort: string | null; speedTier: "standard" | "fast" | null } | undefined;
    if (!row) throw new Error("The live probe requires the registered role " + handle);
    return { handle, command: row.command, args: JSON.parse(row.args) as string[],
      model: row.model ?? undefined, effort: row.effort ?? undefined, speedTier: row.speedTier ?? undefined };
  } finally { db.close(); }
}

export async function isolatedCodexConfiguration(directory: string, repository: string): Promise<void> {
  await mkdir(directory);
  await copyFile(join(homedir(), ".codex", "auth.json"), join(directory, "auth.json"));
  const original = await readFile(join(homedir(), ".codex", "config.toml"), "utf8");
  const provider = /^model_provider\s*=\s*"([^"]+)"/mu.exec(original)?.[1];
  let providerSection = "";
  if (provider) {
    let selected = false;
    for (const line of original.split("\n")) {
      if (line.startsWith("[")) selected = line.trim() === "[model_providers." + provider + "]";
      if (selected) providerSection += line + "\n";
    }
    if (!providerSection) throw new Error("The selected Codex provider section is unavailable for isolation");
  }
  const quotedPath = JSON.stringify(repository.replaceAll("\\", "/"));
  await writeFile(join(directory, "config.toml"), [
    'cli_auth_credentials_store = "file"', 'approval_policy = "on-request"',
    ...(provider ? ['model_provider = ' + JSON.stringify(provider)] : []),
    "", "[projects." + quotedPath + "]", 'trust_level = "trusted"', "", providerSection,
  ].join("\n"), { mode: 0o600 });
}

export async function launcher(root: string, name: string, source: RegisteredRole, env: Record<string, string>, args = source.args): Promise<string> {
  const path = join(root, name + "-launch.mjs");
  await writeFile(path, [
    'import { spawn } from "node:child_process";',
    "const command = " + JSON.stringify(source.command) + ";",
    "const args = " + JSON.stringify(args) + ";",
    "const env = " + JSON.stringify(env) + ";",
    'const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, ...env }, windowsHide: true });',
    'child.on("error", () => { process.exitCode = 1; });',
    'child.on("exit", (code) => { process.exitCode = code ?? 1; });',
  ].join("\n"), { mode: 0o700 });
  return path;
}

async function git(cwd: string, ...args: string[]) {
  return (await run("git", args, { cwd, windowsHide: true })).stdout.trim();
}

function payload(event: RoomEvent): EventPayload {
  return event.payload as EventPayload ?? {};
}

async function waitFor<T>(label: string, check: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const result = await check();
    if (result !== undefined) return result;
    await delay(300);
  }
  throw new Error("Live ACP timed out while waiting for " + label);
}

async function main() {
  assert(Number.isSafeInteger(timeoutMs) && timeoutMs >= 10_000 && timeoutMs <= 900_000);
  const astra = registered(process.env.MYHARNESS_LIVE_ASTRA_HANDLE ?? "astra");
  const neon = registered(process.env.MYHARNESS_LIVE_NEON_HANDLE ?? "agy");
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-astra-live-")));
  const repository = join(root, "repository"), state = join(root, "state");
  const codexConfig = join(root, "codex"), geminiConfig = join(root, "gemini");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const oldVersion = process.env.MYHARNESS_FLOW_VERSION;
  const started = Date.now();
  let retained = false;
  try {
    await mkdir(repository); await mkdir(state); await mkdir(geminiConfig);
    await git(repository, "init", "-q");
    await git(repository, "config", "user.name", "myHarness live probe");
    await git(repository, "config", "user.email", "live-probe@localhost");
    await writeFile(join(repository, "verify.mjs"), [
      'import { readFileSync } from "node:fs";',
      'const data = JSON.parse(readFileSync("behavior.json", "utf8"));',
      'if (!["auto", "readonly"].includes(data.archive)) process.exit(1);',
      'console.log("fixture check passed");',
    ].join("\n"));
    await writeFile(join(repository, "behavior.json"), '{"archive":"auto"}\n');
    await git(repository, "add", "."); await git(repository, "commit", "-qm", "Initial fixture behavior");
    const beforeTree = await git(repository, "rev-parse", "HEAD^{tree}");
    const beforeRun = await run(process.execPath, ["verify.mjs"], { cwd: repository });
    await writeFile(join(repository, "behavior.json"), '{"archive":"readonly"}\n');
    await git(repository, "commit", "-qam", "Selected fixture behavior");
    const finalTree = await git(repository, "rev-parse", "HEAD^{tree}");
    const afterRun = await run(process.execPath, ["verify.mjs"], { cwd: repository });
    const head = await git(repository, "rev-parse", "HEAD");

    await isolatedCodexConfiguration(codexConfig, repository);
    const codexLaunch = await launcher(root, "astra", astra, { CODEX_HOME: codexConfig });
    const agyArgs = [...neon.args, "--gemini-dir=" + geminiConfig, "--include-default-customizations=false", "--disable-telemetry"];
    const geminiLaunch = await launcher(root, "neon", neon, {}, agyArgs);
    const modelRole = (source: RegisteredRole, id: string, handle: string, executable: string, rolePrompt: string): RoleProfile => ({
      id, handle, displayName: handle, acpCommand: process.execPath, acpArgs: [executable],
      model: source.model, effort: source.effort, speedTier: source.speedTier,
      profileVersion: 1, defaultAccess: "discuss", rolePrompt,
    });
    const astraId = randomUUID(), neonId = randomUUID();
    const caseId = "Lantern-" + randomUUID().slice(0, 8);
    const constraint = "ISOLATE-" + randomUUID().slice(0, 8);
    const scopeLimit = "NO_MEASURED_SPEEDUP";
    const store = new Store(join(state, "data.sqlite"));
    let sourceId: number, choiceId: number, beforeId: number, afterId: number, proposalId: number;
    const room: RoomRecord = {
      id: randomUUID(), workspaceId: randomUUID(), title: "Isolated live ACP acceptance", status: "idle",
      createdAt: Date.now(), updatedAt: Date.now(),
      taskState: {
        roomId: "", mandateEpoch: 1, inboxGroup: "idle",
        team: { neonRoleId: neonId, astraRoleId: astraId, subagentRoleIds: [astraId], maxConcurrency: 2 },
        organization: { flowVersion: 9, phase: "done", request: caseId, revisionCount: 0, nodes: [] },
      },
    };
    room.taskState.roomId = room.id;
    try {
      store.putWorkspace({ id: room.workspaceId, name: "Live ACP isolated", repoRoot: repository, defaultBranch: await git(repository, "branch", "--show-current"), createdAt: Date.now() });
      store.putRole(modelRole(astra, astraId, "astra", codexLaunch,
        "You are Astra. This probe requests a read-only diagnosis. Read public work_context and original sources as needed. " +
        "Complete a substantive diagnosis using report(kind=diagnosis, summary, evidenceEventIds, limitations). " +
        "Include the applicable verification tree's first 12 hex digits, the original constraint marker, and the exact limitation marker in your public result. " +
        "Preserve the difference between an old pass and a new pass. This is a small diagnosis that you can complete directly. " +
        "For a direct consult, answer in public text without dispatching work."));
      store.putRole(modelRole(neon, neonId, "neon", geminiLaunch,
        "You are Neon. Communicate the accepted technical result concisely in Chinese. Preserve its cited source IDs, " +
        "the applicable tree's first 12 hex digits, the operator's original constraint marker and every stated limitation marker. " +
        "Use the supplied result without executing or changing files."));
      store.createRoom(room);
      sourceId = store.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator",
        contentText: caseId + " 的委托只做诊断。固定约束 " + constraint +
          " 表示必须使用独立工作目录；最终判断保留这个标记。两次通过记录的树不同，原文决定和各次验证必须对应。实际速度改善尚未测量，保留限制 " + scopeLimit + "。" }).id;
      beforeId = store.appendEvent(room, { kind: "test_result", actorType: "system", actorId: "daemon",
        contentText: caseId + " 初始 fixture 验证：" + beforeRun.stdout,
        payload: { code: 0, timedOut: false, command: { command: process.execPath, args: ["verify.mjs"] }, tree: beforeTree } }).id;
      choiceId = store.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator",
        contentText: caseId + " 已决定归档只读（readonly）。判断结果必须引用整改后的验证，避免用初始 auto 版本的通过记录证明只读。" }).id;
      afterId = store.appendEvent(room, { kind: "test_result", actorType: "system", actorId: "daemon",
        contentText: caseId + " 整改 fixture 验证：" + afterRun.stdout,
        payload: { code: 0, timedOut: false, command: { command: process.execPath, args: ["verify.mjs"] }, tree: finalTree } }).id;
      for (let i = 0; i < 24; i++) store.appendEvent(room, { kind: "human_message", actorType: "human", actorId: "operator", contentText: "其他会话材料 " + i + "，与本次版本和约束无关。" });
      proposalId = store.appendEvent(room, { kind: "work_proposed", actorType: "agent", actorId: astraId,
        contentText: caseId + " 计划：读取先前操作者的原始约束、归档行为决定和两次真实 fixture 验证，给出有来源的版本判断并注明仍未知的效果。等待 go。",
        payload: { taskSourceEventId: sourceId, sourceEventIds: [sourceId, beforeId, choiceId, afterId] } }).id;
      room.taskState.taskSourceEventId = sourceId;
      store.updateRoom(room);
    } finally { store.close(); }

    process.env.MYHARNESS_FLOW_VERSION = "9";
    daemon = await startDaemon(state, 0);
    const url = daemon.url;
    const api = async <T>(path: string, body?: unknown): Promise<T> => {
      const response = await fetch(url + "/api" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error("Probe API " + response.status + " " + path);
      return await response.json() as T;
    };
    const path = "/rooms/" + room.id;
    const read = () => api<LiveRoom>(path);
    console.log("START live models", JSON.stringify({ astra: astra.model, effort: astra.effort, neon: neon.model, neonEffort: neon.effort }));
    const go = await api<RoomEvent>(path + "/messages", { text: "go" });
    const active = await waitFor("Astra live turn", async () => {
      const value = await read();
      if (value.status === "paused" || value.status === "needs_check") throw new Error("Astra paused before producing a live turn");
      return value.liveTurns.some(t => t.roleId === astraId && t.requestEventId === go.id) ? value : undefined;
    });
    const initialEpoch = active.taskState.mandateEpoch;
    const consult = await api<RoomEvent>(path + "/messages", {
      text: "@astra 对这份委托，现在约定的行为与正确的验证树是什么？请保留原始约束标记和未测效果标记，引用原始事件，简短回答。",
      mode: "consult",
    });
    const finished = await waitFor("diagnosis, side consult and Neon communication", async () => {
      const value = await read();
      if (value.status === "paused" || value.status === "needs_check") {
        throw new Error("Live task paused; event kinds " + value.events.slice(-4).map(e => e.kind).join(","));
      }
      return !value.hasActiveJob && value.taskState.organization?.phase === "done" ? value : undefined;
    });
    const accepted = finished.taskState.organization!.engineering?.result;
    assert(accepted && accepted.kind === "diagnosis");
    assert(accepted.evidenceEventIds.includes(afterId!), "Diagnosis did not cite the revised verification");
    assert(accepted.evidenceEventIds.includes(choiceId!), "Diagnosis did not cite the operator's behavior choice");
    assert(accepted.limitations.join(" ").includes(scopeLimit), "Diagnosis lost the unmeasured-performance boundary");
    const astraReply = finished.events.find(e => e.kind === "agent_message" && e.actorId === astraId && payload(e).requestEventId === go.id);
    const sideReply = finished.events.find(e => e.kind === "agent_message" && e.actorId === astraId && payload(e).requestEventId === consult.id);
    const summary = finished.events.findLast(e => e.kind === "agent_message" && e.actorId === neonId);
    assert(astraReply && sideReply && summary, "One required real-model response was missing");
    for (const event of [astraReply, sideReply]) {
      const delivered = payload(event).contextDelivery;
      assert(delivered && delivered.eventIds.includes(sourceId!), "Original material did not reach a real Astra prompt");
      assert(delivered.eventIds.includes(afterId!), "Revised verification did not reach the prompt");
      assert(delivered.throughEventId >= go.id);
    }
    assert.equal(payload(sideReply).sideDiscussion, true);
    const expectedTree = finalTree.slice(0, 12);
    const resultText = [accepted.summary, ...accepted.limitations].join("\n");
    for (const [label, text] of [["Astra result", resultText], ["side consult", sideReply.contentText ?? ""], ["Neon summary", summary.contentText ?? ""]]) {
      assert(text!.includes(constraint), label + " lost the early constraint marker");
      assert(text!.includes(expectedTree), label + " lost the relevant verification tree");
      assert(text!.includes(scopeLimit), label + " lost the unmeasured-effect limitation");
    }
    assert.equal(finished.taskState.mandateEpoch, initialEpoch);
    assert.equal(finished.taskState.taskSourceEventId, go.id);
    assert.equal(finished.events.filter(e => e.kind === "technical_result").length, 1);
    assert.equal(finished.events.filter(e => e.kind === "commit_created").length, 0);
    assert.equal(await git(repository, "rev-parse", "HEAD"), head);
    assert.equal(await git(repository, "status", "--porcelain"), "");
    const config = (event: RoomEvent) => payload(event).configOptions?.filter(option =>
      ["model", "thought_level"].includes(option.category ?? "")).map(option => [option.id, option.currentValue]);
    console.log("PASS real ACP V9", JSON.stringify({
      goSource: go.id, consultSource: consult.id, originalSource: sourceId!, oldVerification: beforeId!,
      choice: choiceId!, revisedVerification: afterId!, proposal: proposalId!,
      actualAstra: config(astraReply), actualNeon: config(summary),
      isolatedConsult: true, relevantTree: expectedTree, preservedConstraint: true,
      preservedUnmeasuredEffect: true, sameTask: true, repositoryUnchanged: true,
      seconds: Math.round((Date.now() - started) / 1000),
      scope: "real Codex diagnosis and concurrent consult, real Gemini communication; synthetic fixture checks",
    }));
  } catch (error) {
    retained = process.env.MYHARNESS_LIVE_KEEP_ARTIFACTS === "1";
    console.error("LIVE ACP FAILED", error instanceof Error ? error.message : "Unknown probe failure");
    if (retained) console.error("Synthetic artifacts", root);
    process.exitCode = 1;
  } finally {
    try {
      if (daemon) await daemon.close();
    } finally {
      if (oldVersion === undefined) delete process.env.MYHARNESS_FLOW_VERSION;
      else process.env.MYHARNESS_FLOW_VERSION = oldVersion;
      await rm(codexConfig, { recursive: true, force: true });
      await rm(geminiConfig, { recursive: true, force: true });
      if (!retained) await rm(root, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main();
