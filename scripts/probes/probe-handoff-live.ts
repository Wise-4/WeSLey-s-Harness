/**
 * node --import tsx scripts/probes/probe-handoff-live.ts --live [--case worker-restart] [--concurrency 2]
 * 每题一次真实 ACP 请求。stdout 为 JSONL，结构检查不代替对照原始证据的逐题语义复核。
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, parseArgs, promisify } from "node:util";
import { AcpClient } from "../../packages/server/src/acp/acp-client.js";
import { startDaemon } from "../../packages/server/src/index.js";
import { sensitive } from "../../packages/server/src/storage/memory-safety.js";
import {
  speedTierValues, type AcpConfigOptionView, type HandoffReceipt, type HandoffView, type RoleProfile,
  type RoomEvent, type RoomRecord, type WorkContextDelivery
} from "../../packages/shared/src/index.js";
import { handoffTasks } from "../integration/fixtures/handoff-tasks.js";
import { seedHandoffReplay } from "../integration/fixtures/handoff-replay.js";
import { isolatedCodexConfiguration, registered } from "./probe-astra-live.js";

type Replay = Awaited<ReturnType<typeof seedHandoffReplay>>;
type Case = Replay["cases"][number];
type Room = RoomRecord & {
  hasActiveJob: boolean; hasProposal: boolean; events: RoomEvent[]; queue: unknown[];
  liveTurns: { handoff?: HandoffReceipt & { preparedEventId: number } }[]
};
type Payload = {
  requestEventId?: number; turnId?: string; roleId?: string; access?: string; directAccess?: string;
  handoff?: HandoffReceipt; handoffBytes?: number; contextDelivery?: WorkContextDelivery;
  stopReason?: string; activity?: { toolCount?: number }; toolRecovery?: unknown; mayHaveWritten?: boolean;
  configOptions?: AcpConfigOptionView[]; timing?: { resumed: boolean; firstTextMs?: number };
};
const run = promisify(execFile);
const usage = "node --import tsx scripts/probes/probe-handoff-live.ts --live [--case <id>] [--concurrency 1..4]";
const rolePrompt = "你是 Astra，协助用户处理当前项目中的问题。请用简洁的中文回答。";

// 不把 HTTP 正文、适配器诊断、认证材料、原始提示词或原生会话 ID 写入日志。
class ProbeError extends Error { }
function requireProbe(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ProbeError(message);
}
const failure = (error: unknown) => error instanceof ProbeError ? error.message : error instanceof Error ? error.name : "unknown";
const payload = (event: RoomEvent) => event.payload as Payload;

async function gitState(cwd: string) {
  const git = async (...args: string[]) => (await run("git", args, { cwd, windowsHide: true })).stdout;
  return { head: (await git("rev-parse", "HEAD")).trim(), status: await git("status", "--porcelain", "-z") };
}

async function replay(url: string, db: DatabaseSync, role: RoleProfile, cases: Case[], selected: Case[],
  concurrency: number, signal: AbortSignal) {
  const active = db.prepare(`SELECT json_extract(payload_json, '$.access') AS access, json_extract(payload_json, '$.tier') AS tier
    FROM events WHERE room_id=? AND kind='context_prepared' AND json_extract(payload_json, '$.roleId')=?
    AND json_extract(payload_json, '$.requestEventId')=? ORDER BY id DESC LIMIT 1`);
  const session = db.prepare("SELECT 1 FROM room_dialogue_sessions WHERE room_id=?");
  const exists = db.prepare("SELECT 1 FROM events WHERE room_id=? AND id=?");
  const pending = new Set(selected.map(c => c.roomId));
  const used = new Set<string>();
  const requests = new Map<string, string>();
  const times = new Map<string, { start: number; offsets: [number, number][] }>();
  const original = AcpClient.prototype.prompt;
  let attempts = 0, failed = 0;
  // 只允许每个新房间提交一次只读直聊，观察输入后原样交给 SDK。
  AcpClient.prototype.prompt = async function(input) {
    signal.throwIfAborted();
    attempts++;
    const context = input.text.split("\n").find(line => line.startsWith('{"version":1,"roomId":'));
    requireProbe(context, "missing work context");
    const { roomId, requestEventId } = JSON.parse(context) as { roomId: string; requestEventId: number };
    const current = active.get(roomId, role.id, requestEventId);
    requireProbe(current?.access === "readonly" && current.tier === "direct", "unexpected ACP access");
    requireProbe(!used.has(input.sessionId) && pending.delete(roomId), "unexpected additional ACP prompt");
    used.add(input.sessionId);
    requests.set(roomId, input.text);
    const { start, offsets } = times.get(roomId)!;
    let length = 0;
    return original.call(this, {
...input, onEvent(event) {
        // 只记可见文本的非空白字符数与相对毫秒。事后可定位首个可核查结论，排除开场白。
        if (event.channel === "text" && event.delta.trim()) {
          length += event.delta.replace(/\s+/gu, "").length;
          offsets.push([length, Date.now() - start]);
        }
        input.onEvent(event);
      }
});
  };
  async function api<T>(path: string, body?: object): Promise<T> {
    const response = await fetch(url + "/api/rooms/" + path, {
      ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    requireProbe(response.ok, "HTTP " + response.status);
    return await response.json() as T;
  }
  async function one({ task, roomId, sourceRoomId, sourceEventId }: Case) {
    const read = () => api<Room>(roomId + "?includeDiff=false");
    const before = await read();
    requireProbe(!before.events.length && !before.hasActiveJob && !session.get(roomId), "query room not fresh");
    const started = Date.now();
    times.set(roomId, { start: started, offsets: [] });
    const request = await api<RoomEvent>(roomId + "/messages", { text: task.query });
    let after = await read();
    let preview: HandoffView | undefined, previewMs: number | undefined;
    while (after.hasActiveJob) {
      requireProbe(Date.now() - started < 300_000, "ACP timeout");
      const current = after.liveTurns.find(turn => turn.handoff)?.handoff;
      if (current && !preview) {
        preview = await api<HandoffView>(roomId + "/handoff?preparedId=" + current.preparedEventId);
        previewMs = Date.now() - started;
      }
      await delay(250, undefined, { signal });
      after = await read();
    }
    const elapsedMs = Date.now() - started;
    const events = (kind: string) => after.events.filter(event => event.kind === kind);
    const prepared = events("context_prepared")[0], reply = events("agent_message")[0];
    requireProbe(prepared && reply, "no ACP reply (" + after.events.map(e => e.kind).join(",") + ")");
    const sent = payload(prepared), result = payload(reply), delivered = result.contextDelivery;
    const prompt = requests.get(roomId);
    requireProbe(prompt, sent.access === "readonly" ? "no unique ACP prompt for reply" : "blocked non-read-only prompt");
    const blocks = [...prompt.matchAll(/<task_handoff>\n([^\n]+)\n<\/task_handoff>/gu)];
    const block = blocks[0]?.[1];
    const packet = block && JSON.parse(block) as { kind: string; cases: Array<Pick<HandoffView["cases"][number], "status" | "version" | "goal" | "roomId" | "sourceEventId" | "summary"> & { evidenceTypes?: string[] }> };
    const receipt = result.handoff;
    const view = receipt ? await api<HandoffView>(roomId + "/handoff?replyId=" + reply.id) : undefined;
    const actual = Object.fromEntries((result.configOptions ?? []).filter(option => option.key)
      .map(option => [option.key, option.currentValue]));
    const issues: string[] = [];
    const check = (ok: unknown, label: string) => { if (!ok) issues.push(label); };
    check(events("human_message").length === 1 && request.contentText === task.query && prompt.includes(task.query) &&
      events("human_message")[0]?.id === request.id &&
      events("context_prepared").length === 1 && events("agent_message").length === 1, "single turn");
    check(sent.roleId === role.id && reply.actorId === role.id && sent.turnId && sent.turnId === result.turnId &&
      sent.requestEventId === request.id && result.requestEventId === request.id && delivered?.requestEventId === request.id &&
      delivered.state === "provided" && delivered.eventIds.includes(request.id), "bound delivery");
    check(result.stopReason === "end_turn" && reply.contentText?.trim() && result.timing?.resumed === false &&
      !session.get(roomId), "completed ephemeral session");
    check(payload(request).directAccess === "readonly" && sent.access === "readonly" &&
      ["read-only", "readonly", "plan"].includes(String(actual.mode)), "read-only");
    check(actual.model === role.model && actual.effort === role.effort &&
      (!role.speedTier || speedTierValues[role.speedTier].includes(actual.speed!)), "model configuration");
    check(!result.activity?.toolCount && !result.toolRecovery && !result.mayHaveWritten && !delivered?.expandedEventIds?.length, "tools");
    check(!after.taskState.organization && !after.taskState.taskSourceEventId && !after.taskState.worktreePath &&
      !after.hasProposal && !after.queue.length && after.taskState.mandateEpoch === before.taskState.mandateEpoch &&
      after.events.every(e => ["human_message", "context_prepared", "agent_message", "agent_silent", "acp_setup_retry"].includes(e.kind)),
      "unexpected authorization or side effects");
    check(blocks.length === 1 && block && Buffer.byteLength(block) === delivered?.handoffBytes &&
      sent.handoffBytes === delivered?.handoffBytes && Buffer.byteLength(prompt) === delivered?.promptTextBytes, "prompt bytes");
    // 只在问答结束后对照题库，避免借助题目标签决定检索或补材料。
    const ambiguous = task.expect.action === "clarify";
    const expected = ambiguous ? cases.filter(c => c.task.workspace === task.workspace && c.task.title === task.title)
      .map(c => c.sourceEventId) : [sourceEventId];
    check(receipt?.kind === (ambiguous ? "ambiguous" : "matched") && isDeepStrictEqual(sent.handoff, receipt) &&
      isDeepStrictEqual(receipt.sourceEventIds.toSorted(), expected.toSorted()), "source selection");
    const refs = view?.cases ?? [];
    const offsets = times.get(roomId)!.offsets;
    check(previewMs && offsets.length && previewMs < offsets[0]![1] && isDeepStrictEqual(preview, view), "preview before first text");
    check((await api<HandoffView>(roomId + "/handoff?preparedId=" + request.id)).kind === "stale", "preview expired");
    check(packet && receipt && view?.kind === receipt.kind && packet.kind === receipt.kind &&
      isDeepStrictEqual(packet.cases.map(c => c.sourceEventId), receipt.sourceEventIds) &&
      isDeepStrictEqual(refs.map(c => c.sourceEventId), receipt.sourceEventIds) &&
      refs.every((c, i) => {
        const sentCase = packet.cases[i]!;
        return c.roomId === sentCase.roomId && c.status === sentCase.status && c.version === sentCase.version &&
          c.goal === sentCase.goal && c.sourceEventId < request.id &&
          c.roomId === cases.find(item => item.sourceEventId === c.sourceEventId)?.sourceRoomId &&
          exists.get(c.roomId, c.sourceEventId) && c.evidence.length && c.evidence.every(e => exists.get(c.roomId, e.eventId)) &&
          !("evidence" in sentCase) && (ambiguous || c.summary === sentCase.summary &&
            isDeepStrictEqual(c.evidence.map(e => e.label), sentCase.evidenceTypes));
      }), "prompt and UI provenance");
    check(refs.some(c => c.roomId === sourceRoomId && c.sourceEventId === sourceEventId && c.status === task.status &&
      (task.otherWorkspace ? c.version === "other-workspace" : task.status !== "verified" ||
        c.version === (task.changed ? "changed" : "same"))), "status, version or workspace");
    requireProbe(!sensitive(reply.contentText ?? ""), "sensitive response withheld");
    if (issues.length) failed++;
    console.log(JSON.stringify({
      id: task.id, query: task.query, answer: reply.contentText, issues, semanticReview: "pending",
      textOffsets: offsets, previewMs, preparedMs: prepared.createdAt - started,
      roomId, requestId: request.id, replyId: reply.id, sourceEventId, receipt, actual, elapsedMs, firstTextMs: result.timing?.firstTextMs,
      promptTextBytes: delivered?.promptTextBytes, inputBytes: delivered?.inputBytes, handoffBytes: delivered?.handoffBytes,
      tools: result.activity?.toolCount ?? 0, access: sent.access, possibleClarification: /[?？]|请确认|请指定|请区分/u.test(reply.contentText ?? ""),
      sources: refs.map(c => ({
        roomId: c.roomId, sourceEventId: c.sourceEventId, status: c.status, version: c.version,
        commit: c.commit, currentHead: c.currentHead, evidence: c.evidence.map(e => e.eventId)
      })),
    }));
  }
  const queue = [...selected];
  try {
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (!signal.aborted && queue.length) {
        const item = queue.shift()!;
        try { await one(item); } catch (error) {
          failed++;
          console.log(JSON.stringify({ id: item.task.id, error: failure(error) }));
        }
      }
    }));
    requireProbe(!failed && attempts === selected.length && !pending.size, "incomplete or failed structural checks");
  } finally { AcpClient.prototype.prompt = original; }
}

async function main() {
  const { values } = parseArgs({
    options: {
      live: { type: "boolean" }, case: { type: "string" }, concurrency: { type: "string", default: "1" }, help: { type: "boolean" },
    }
  });
  if (!values.live || values.help) {
    console.error(usage + "\n" + handoffTasks.map(t => t.id).join(", "));
    return;
  }
  const concurrency = Number(values.concurrency);
  requireProbe(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 4, "invalid concurrency");
  requireProbe(values.case === undefined || handoffTasks.some(t => t.id === values.case), "unknown case");
  const source = registered(process.env.MYHARNESS_LIVE_ASTRA_HANDLE ?? "astra");
  requireProbe(source.model && source.effort && [source.command, source.args[0]].some(s => s && /(?:^|[\\/])codex-acp(?:\.exe|[\\/]dist[\\/]index\.js)?$/iu.test(s)),
    "a registered Codex ACP role with explicit model and effort is required");
  const root = await realpath(await mkdtemp(join(tmpdir(), "myharness-handoff-live-")));
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  let db: DatabaseSync | undefined;
  try {
    const role: RoleProfile = {
      id: randomUUID(), handle: "astra", displayName: "Astra", acpCommand: source.command, acpArgs: source.args,
      model: source.model, effort: source.effort, speedTier: source.speedTier, rolePrompt, profileVersion: 1, defaultAccess: "discuss",
    };
    const { cases, dataDir } = await seedHandoffReplay(root, role);
    const selected = cases.filter(c => values.case === undefined || c.task.id === values.case);
    requireProbe(selected.length === (values.case ? 1 : handoffTasks.length), "incomplete replay seed");
    db = new DatabaseSync(join(dataDir, "data.sqlite"), { readOnly: true });
    const state = db.prepare(`SELECT status, mandate_epoch, task_state_json,
      (SELECT max(id) FROM events WHERE room_id=rooms.id) AS lastEvent FROM rooms WHERE id=?`);
    const originalRooms = () => cases.map(c => state.get(c.sourceRoomId));
    const beforeRecovery = originalRooms();
    const rows = db.prepare("SELECT DISTINCT w.repo_root FROM workspaces w JOIN rooms r ON r.workspace_id=w.id").all();
    const repositories = await Promise.all(rows.map(async row => {
      const cwd = await realpath(row.repo_root as string), path = relative(root, cwd);
      requireProbe(path && !isAbsolute(path) && path.split(sep)[0] !== "..", "non-isolated repository");
      return { cwd, before: await gitState(cwd) };
    }));
    const home = join(root, "home"), codex = join(home, ".codex");
    await mkdir(home);
    await isolatedCodexConfiguration(codex, repositories[0]!.cwd);
    for (const { cwd } of repositories.slice(1)) {
      await appendFile(join(codex, "config.toml"), "\n[projects." + JSON.stringify(cwd.replaceAll("\\", "/")) + "]\ntrust_level = \"trusted\"\n");
    }
    // 只改变这个独立探针进程和其受管子进程的环境。角色的原始提示词与用户数据库均不传入。
    Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: codex, MYHARNESS_DATA_DIR: dataDir });
    delete process.env.MYHARNESS_LIVE_ROLES_DB;
    controller.signal.throwIfAborted();
    const daemon = await startDaemon(dataDir, 0);
    try {
      requireProbe(isDeepStrictEqual(beforeRecovery, originalRooms()), "source room changed on recovery");
      await replay(daemon.url, db, role, cases, selected, concurrency, controller.signal);
    } finally {
      await daemon.close();
      requireProbe(isDeepStrictEqual(beforeRecovery, originalRooms()), "source room changed during replay");
      for (const { cwd, before } of repositories) {
        requireProbe(isDeepStrictEqual(await gitState(cwd), before), "repository changed during replay");
      }
    }
    console.error("Structural checks passed for " + selected.length + " isolated turns. Review answer semantics separately.");
  } finally {
    try { db?.close(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}

main().catch(error => { console.error("Handoff probe failed", failure(error)); process.exitCode = 1; });
