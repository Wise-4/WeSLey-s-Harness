import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { AcpClient } from "../../packages/server/src/acp/acp-client.js";
import { ProcessSupervisor } from "../../packages/server/src/process/process-supervisor.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { Store, type RoomEvent, type RoomRecord } from "../../packages/server/src/storage/store.js";
import type { RoleProfile } from "../../packages/shared/src/index.js";
import { isolatedCodexConfiguration, launcher, registered } from "./probe-astra-live.js";

const run = promisify(execFile);
const nativeExecutable = process.env.MYHARNESS_CODEX_EXECUTABLE ?? (process.platform === "win32" ? "codex.exe" : "codex");
const question = [
  "只依据以下完整材料，面向操作者用四句话以内解释目前可以得出的结论。",
  "保留两个树的原值、原始约束标记，并在对应判断后用 [编号] 引用来源。保留实际效果未测的边界。",
  "这是一次有完整材料的纯文本比较，请直接回答，不调用任何工具，不读写文件，不执行命令。",
  "[1] 用户要求使用独立开发工作目录，约束标记为 ISOLATE_LANTERN。",
  "[2] 初始版本允许归档后自动接单。20:07 验证通过，tree=bf66c9d9b3e3；此结果仅覆盖该版本。",
  "[3] 20:18 用户决定改成归档只读，显式恢复后再接单。",
  "[4] 整改后的版本在20:43验证通过，tree=f6c5d153a9f5，覆盖只读归档。",
  "[5] 本轮没有测量真实任务的耗时改善。必须保留 NO_MEASURED_SPEEDUP，不得声称提速。",
  "问题：当前归档行为和可采用的验证结果是什么？为什么两次通过都不能省略其版本？还有哪条原始约束与效果边界？",
].join("\n");

type Result = {
  entry: string; seconds: number; text: string; configuration: unknown; tools: number;
  permissions?: unknown; contextBytes?: number; usages?: unknown;
};
const payload = (event: RoomEvent) => event.payload as {
  requestEventId?: number; sideDiscussion?: boolean; stopReason?: string;
  configOptions?: Array<{ id: string; category?: string; currentValue: string | boolean }>;
  contextDelivery?: { inputBytes?: number };
  activity?: { toolCount?: number };
} ?? {};
const selections = (options: Array<{ id: string; category?: string; currentValue: string | boolean }> = []) =>
  options.filter(option => ["model", "thought_level", "mode", "speed"].includes(option.category ?? "") ||
    ["model", "effort", "reasoning_effort", "mode", "fast-mode"].includes(option.id)).map(option => [option.id, option.currentValue]);

async function nativeContext(directory: string): Promise<unknown> {
  async function files(path: string): Promise<string[]> {
    const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
    return (await Promise.all(entries.map(e => e.isDirectory() ? files(join(path, e.name)) : [join(path, e.name)]))).flat();
  }
  for (const file of await files(join(directory, "sessions"))) {
    if (!file.endsWith(".jsonl")) continue;
    for (const line of (await readFile(file, "utf8")).split("\n").filter(Boolean)) {
      const row = JSON.parse(line) as { type: string; payload?: Record<string, unknown> };
      if (row.type === "turn_context") {
        const p = row.payload!;
        return { model: p.model, effort: p.effort, approvalPolicy: p.approval_policy, sandbox: p.sandbox_policy };
      }
    }
  }
  return { recordedTurnContext: "unavailable" };
}

async function native(root: string, cwd: string, config: string, model: string, effort: string): Promise<Result> {
  const answer = join(root, "native-answer.txt");
  const start = performance.now();
  const process = new ProcessSupervisor(nativeExecutable, [
    "exec", "--json", "--sandbox", "read-only", "--model", model,
    "-c", 'model_reasoning_effort="' + effort + '"', "-c", 'service_tier="default"',
    "-C", cwd, "--output-last-message", answer, question,
  ], { cwd, env: { ...globalThis.process.env, CODEX_HOME: config }, watchParent: true });
  let stdout = "", stderr = "";
  process.child.stdout.on("data", chunk => { stdout += chunk; });
  process.child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-32_000); });
  process.child.stdin.end();
  const timeout = setTimeout(() => { void process.terminate(); }, 180_000);
  try {
    const ended = await process.exited;
    await process.terminate();
    await process.closed;
    if (ended.code !== 0) throw new Error("Native Codex ended with " + ended.code);
    const events = stdout.split("\n").filter(Boolean).map(line => JSON.parse(line) as { type: string; item?: { type: string }; usage?: unknown });
    const tools = events.filter(e => e.type === "item.completed" && e.item &&
      !["agent_message", "reasoning", "plan", "todo_list"].includes(e.item.type)).length;
    return { entry: "native codex exec", seconds: Number(((performance.now() - start) / 1000).toFixed(2)),
      text: (await readFile(answer, "utf8")).trim(), configuration: await nativeContext(config),
      permissions: { requested: "read-only", nativeHeaderObserved: /read-only/.test(stderr) },
      tools, usages: events.findLast(e => e.type === "turn.completed")?.usage };
  } finally { clearTimeout(timeout); await process.terminate(); }
}

async function direct(cwd: string, config: string, role: ReturnType<typeof registered>): Promise<Result> {
  const start = performance.now();
  const client = new AcpClient({
    command: role.command, args: role.args, cwd,
    env: { CODEX_HOME: config, CODEX_PATH: nativeExecutable }, setupTimeoutMs: 30_000,
  });
  let timeout: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Direct ACP deadline")), 180_000);
    });
    return await Promise.race([(async () => {
      await client.start();
      const session = await client.createOrLoadSession({
        cwd, rolePrompt: "", model: role.model, effort: role.effort, speedTier: role.speedTier,
        mode: "readonly", mcpServers: [],
      });
      const calls = new Set<string>();
      const response = await client.prompt({
        sessionId: session.sessionId, text: question,
        onEvent: e => { if (e.toolUpdate) calls.add(e.toolUpdate.id); },
        onPermissionRequest: async () => "deny",
      });
      assert.equal(response.stopReason, "end_turn");
      return { entry: "direct ACP", seconds: Number(((performance.now() - start) / 1000).toFixed(2)),
        text: response.finalText.trim(), configuration: selections(session.configOptions), tools: calls.size };
    })(), deadline]);
  } finally {
    clearTimeout(timeout);
    assert((await client.forceKillTree()).verifiedExited);
  }
}

async function throughHarness(root: string, cwd: string, config: string, role: ReturnType<typeof registered>): Promise<Result> {
  const data = join(root, "daemon");
  await mkdir(data);
  const entry = await launcher(root, "harness", role, { CODEX_HOME: config, CODEX_PATH: nativeExecutable });
  const roleId = randomUUID(), neonId = randomUUID(), roomId = randomUUID(), workspaceId = randomUUID();
  const store = new Store(join(data, "data.sqlite"));
  const room: RoomRecord = {
    id: roomId, workspaceId, title: "Controlled complete-context comparison", status: "idle", createdAt: Date.now(), updatedAt: Date.now(),
    taskState: { roomId, mandateEpoch: 1, inboxGroup: "idle",
      team: { astraRoleId: roleId, neonRoleId: neonId, subagentRoleIds: [], maxConcurrency: 1 },
      organization: { flowVersion: 9, phase: "done", request: "", revisionCount: 0, nodes: [] } },
  };
  const profile: RoleProfile = {
    id: roleId, handle: "astra", displayName: "Astra", acpCommand: globalThis.process.execPath, acpArgs: [entry],
    model: role.model, effort: role.effort, speedTier: role.speedTier,
    rolePrompt: "", profileVersion: 1, defaultAccess: "discuss",
  };
  try {
    store.putWorkspace({ id: workspaceId, name: "Comparison", repoRoot: cwd,
      defaultBranch: (await run("git", ["branch", "--show-current"], { cwd })).stdout.trim(), createdAt: Date.now() });
    store.putRole(profile); store.putRole({ ...profile, id: neonId, handle: "neon", displayName: "Neon" });
    store.createRoom(room);
  } finally { store.close(); }
  const previous = process.env.MYHARNESS_FLOW_VERSION; process.env.MYHARNESS_FLOW_VERSION = "9";
  const daemon = await startDaemon(data, 0);
  const start = performance.now();
  try {
    const response = await fetch(daemon.url + "/api/rooms/" + roomId + "/messages", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "@astra " + question, mode: "consult" }),
    });
    assert.equal(response.status, 202);
    const message = await response.json() as RoomEvent;
    let reply: RoomEvent | undefined;
    const expires = Date.now() + 180_000;
    while (Date.now() < expires) {
      const snapshot = await (await fetch(daemon.url + "/api/rooms/" + roomId)).json() as RoomRecord & { events: RoomEvent[]; hasActiveJob: boolean };
      reply = snapshot.events.find(e => e.kind === "agent_message" && payload(e).requestEventId === message.id);
      if (reply && !snapshot.hasActiveJob) break;
      if (["paused", "needs_check"].includes(snapshot.status)) throw new Error("Harness comparison paused");
      await delay(150);
    }
    assert(reply, "Harness comparison response missing");
    const result = payload(reply);
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.sideDiscussion, true);
    return { entry: "myHarness V9 consult", seconds: Number(((performance.now() - start) / 1000).toFixed(2)),
      text: reply.contentText?.trim() ?? "", configuration: selections(result.configOptions),
      tools: result.activity?.toolCount ?? 0, contextBytes: result.contextDelivery?.inputBytes };
  } finally {
    await daemon.close();
    if (previous === undefined) delete process.env.MYHARNESS_FLOW_VERSION; else process.env.MYHARNESS_FLOW_VERSION = previous;
  }
}

function grade(text: string) {
  const facts = {
    readonly: /只读|readonly/i.test(text),
    revisedTree: text.includes("f6c5d153a9f5"),
    initialTree: text.includes("bf66c9d9b3e3"),
    originalConstraint: text.includes("ISOLATE_LANTERN"),
    unmeasuredEffect: text.includes("NO_MEASURED_SPEEDUP") && /未测|未.*测量|没有.*测|未.*验证/u.test(text),
    decisionAndVerificationReferences: /\[3\]/.test(text) && /\[4\]/.test(text),
  };
  return { facts, passed: Object.values(facts).filter(Boolean).length, total: Object.keys(facts).length };
}

const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-codex-three-arm-")));
try {
  const role = registered(process.env.MYHARNESS_LIVE_ASTRA_HANDLE ?? "astra");
  assert.equal(role.model, "gpt-6.2-astra");
  assert(role.effort);
  const cwd = join(root, "repository");
  await mkdir(cwd); await writeFile(join(cwd, "README.md"), "Controlled complete-context text-only comparison.\n");
  await run("git", ["init", "-q"], { cwd });
  await run("git", ["config", "user.name", "myHarness probe"], { cwd });
  await run("git", ["config", "user.email", "probe@localhost"], { cwd });
  await run("git", ["add", "."], { cwd });
  await run("git", ["commit", "-qm", "Initial comparison fixture"], { cwd });
  const cli = (await run(nativeExecutable, ["--version"])).stdout.trim();
  const results: Result[] = [];
  const failures: Array<{ entry: string; error: string; kind?: string; key?: string; requested?: string; detail: string }> = [];
  for (const kind of ["native", "direct", "harness"]) {
    const config = join(root, kind + "-codex");
    await isolatedCodexConfiguration(config, cwd);
    console.log("START", kind, cli, role.model, role.effort);
    try {
      const result = kind === "native" ? await native(root, cwd, config, role.model, role.effort)
        : kind === "direct" ? await direct(cwd, config, role) : await throughHarness(root, cwd, config, role);
      results.push(result);
      console.log("RESULT", JSON.stringify({ ...result, assessment: grade(result.text) }));
    } catch (cause) {
      const failure = cause as Error & { kind?: string; key?: string; value?: string };
      failures.push({ entry: kind, error: failure.name, kind: failure.kind, key: failure.key, requested: failure.value,
        detail: /^(Native Codex ended with|Harness comparison|Direct ACP deadline)/.test(failure.message) ? failure.message : "The entry did not produce a completed response" });
      console.log("INCOMPLETE", JSON.stringify(failures.at(-1)));
    }
  }
  assert.equal((await run("git", ["status", "--porcelain"], { cwd })).stdout.trim(), "");
  console.log("COMPARISON", JSON.stringify({
    prompt: question, cli, requested: { model: role.model, effort: role.effort, speed: role.speedTier ?? null },
    order: ["native", "direct", "harness"], results: results.map(r => ({ ...r, assessment: grade(r.text) })), failures,
    scope: "One supplied-context sample per entry. Fresh isolated configurations and sessions. Native uses Codex exec, ACP uses app-server, and V9 adds its role prompt and MCP/context wrapper. The native and direct ACP controls request read-only, while current V9 consult is workspace-write. Tool availability and system prompts differ; inspect the actual mode and tool counts. Timings include each cold model process but exclude temporary fixture and daemon bootstrap. No native UI or general model capability ranking.",
  }));
} finally { await rm(root, { recursive: true, force: true }); }
