import type { EngineeringResult, RoomEvent, RoomRecord, TaskLesson, TaskMemory } from "@myharness/shared";
import { sensitive, preferenceStatements, repeatedPreference } from "../storage/memory-safety.js";
import type { Store } from "../storage/store.js";

const nextSteps: Record<TaskMemory["status"], string> = {
  proposal: "核对待选方案和当前范围，执行前取得本次授权。",
  paused: "到原会话核对未完成项和进程状态，再决定是否恢复。",
  ended: "操作者已结束此项工作。重新实施需要新的委托。",
  running: "先核对原会话进度，避免重复派工。",
  decision: "回原会话确认未决选择。",
  discussed: "对照原始材料核实讨论结论。",
  diagnosis: "核实根因在当前环境是否仍能复现。",
  poc: "先核对实验范围，再决定是否扩大验证。",
  verified: "核对当前提交、工作树与原验收范围。",
};

const compact = (s: string, max = 240) => {
  const value = s.replace(/\s+/gu, " ").trim();
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
};
const distinct = (items: string[], count = 4) => [...new Set(items.filter(Boolean).map(s => compact(s, 320)))].slice(-count);
const omit = (text: string) => sensitive(text) ||
  /(?:不要|别|禁止|无需)(?:记忆|记录|保存|记住|沉淀)|仅限本(?:次|轮|会话)|do not (?:save|remember|retain)/iu.test(text);

// 普通对话不需要额外一次模型调用。只提取明确标注的结论，不猜测未写出的根因。
function statedLesson(text: string): TaskLesson {
  const lines = text.replaceAll("**", "").split(/[\n。]/u).map(l => l.replace(/^[\s#>*\-\d.、]+/u, ""));
  const field = (key: string) => {
    const label = new RegExp("^(" + key + ")\\s*[:：]", "iu");
    return lines.find(l => label.test(l))?.replace(label, "").trim();
  };
  const failed = field("已排除|失败尝试|无效尝试|failed attempts");
  const limit = field("限制|不适用|失效条件|limitations");
  return {
cause: field("根因|原因|root cause"), reuse: field("复用建议|可复用做法|复用|reuse"),
    attempts: failed ? [failed] : [], invalidWhen: limit ? [limit] : [], next: field("下一步|后续|next|next step")
};
}

type EventInfo = Partial<EngineeringResult> & {
  stage?: string;
  requestEventId?: number; taskSourceEventId?: number; proposalEventId?: number; acceptanceRevision?: number;
  audience?: string; instanceId?: string; toolRecovery?: unknown; emptyFailure?: unknown; directAccess?: string;
  externalHistory?: boolean; sourceEventIds?: number[]; verdict?: string; code?: number; timedOut?: boolean; tree?: string;
};
const meta = (event: RoomEvent) => (event.payload ?? {}) as EventInfo;

function evidenceFor(result: EventInfo, events: RoomEvent[], taskId: number) {
  const tree = result.snapshot?.worktreeTree;
  if (!tree || !result.commit || result.acceptanceRevision === undefined) return false;
  const bound = events.filter(e => meta(e).taskSourceEventId === taskId && meta(e).acceptanceRevision === result.acceptanceRevision);
  return bound.some(e => e.kind === "test_result" && meta(e).code === 0 && !meta(e).timedOut && meta(e).tree === tree) &&
    bound.some(e => e.kind === "work_audit" && meta(e).verdict === "pass" && meta(e).snapshot?.worktreeTree === tree);
}

function labels(event: RoomEvent) {
  switch (event.kind) {
    case "test_result": return "回归";
    case "work_audit": return "独立审核";
    case "work_proposed": return "原方案";
    case "human_message": return "用户补充";
    case "work_progress": return "进展";
    case "decision_requested": return "待决事项";
    default: return "依据";
  }
}

/** 从同一次委托的公开事件生成可丢弃的索引，不写档案、会话或派工状态。 */
function project(store: Store, room: RoomRecord, goal: RoomEvent, source: RoomEvent) {
  const { id: roomId, workspaceId } = room;
  const input = meta(goal), result = meta(source), direct = source.kind === "agent_message";
  if (goal.kind !== "human_message" || goal.roomId !== roomId || !goal.contentText || input.externalHistory ||
    input.directAccess === "readonly" || omit(goal.contentText) || omit(room.title) || store.memory.memorySourceUsed(goal.id) ||
    store.memory.withdrawnMessage(goal) || store.memory.withdrawnMessage(source)) return;
  const prior = store.tasks.byTask(goal.id);
  // 结果已落库后，简报中断或重启不能推翻同一委托的验收回执。
  if (source.kind !== "technical_result" && prior && ["verified", "diagnosis", "poc"].includes(prior.status)) return;
  if (direct && (input.directAccess !== "edit" ||
    result.audience === "progress" || result.instanceId || result.toolRecovery || result.emptyFailure || result.externalHistory ||
    preferenceStatements(goal.contentText).length || repeatedPreference(goal.contentText) ||
    prior?.status === "proposal")) return;
  const get = (id: number) => {
    const e = store.roomEvents.getEvent(workspaceId, id);
    return e && e.roomId === roomId && e.id < source.id ? e : undefined;
  };
  const plan = input.proposalEventId && get(input.proposalEventId);
  const proposal = plan && (plan.kind === "work_proposed" || plan.kind === "agent_message") ? plan : undefined;
  const planData = proposal && meta(proposal);
  const origin = planData?.requestEventId ?? planData?.taskSourceEventId;
  const origins = new Set([...(input.sourceEventIds ?? []), ...(planData?.sourceEventIds ?? []), ...origin ? [origin] : []]);
  const inputs = [...origins].map(get).filter((e): e is RoomEvent => !!e && e.kind === "human_message");
  if (inputs.some(e => omit(e.contentText ?? "") || meta(e).directAccess === "readonly" || store.memory.withdrawnMessage(e))) return;
  const ids = result.evidenceEventIds ?? result.sourceEventIds ?? [];
  const referenced = ids.map(get).filter((e): e is RoomEvent => !!e);
  const technical = source.kind === "technical_result";
  const milestones = direct ? [] : store.roomEvents.workMilestones(roomId, goal.id, 0).filter(m => m.id <= source.id && m.id !== goal.id);
  const progress = milestones.filter(m => m.kind === "work_progress" && m.summary);
  // 进展栏只存短预览。先检查完整的纠偏和补充原话，再截取可复用片段。
  const corrections = milestones.filter(m => m.kind === "human_message").map(m => m.id === source.id ? source : get(m.id)!);
  if (corrections.some(c => omit(c.contentText ?? "") || store.memory.withdrawnMessage(c))) {
    store.tasks.remove(goal.id);
    return;
  }
  const raw = result.summary ?? source.contentText ?? "";
  let status: TaskMemory["status"];
  let summary = raw;
  if (technical) {
    if (!referenced.length || referenced.length !== ids.length || !result.kind) return;
    if (result.kind === "change" && !evidenceFor(result, referenced, goal.id)) return;
    status = result.kind === "change" ? "verified" : result.kind;
  } else if (direct) {
    if (raw.trim().length < 28 || !/(?:根因|原因|结论|建议|方案|问题|发现|验证|失败|待办|下一步|修改|实现|修复|已完成|证据|结果|测试|实验|决定|复现|未完成|diagnos|result|observed|fixed|next step|verified|test|evidence|decision)/iu.test(raw)) return;
    status = "discussed";
  } else if (source.kind === "work_proposed") status = "proposal";
  else if (source.kind === "decision_requested") status = "decision";
  else if (source.kind === "work_progress" && (result.stage === "ended" || result.stage === "withdrawn")) status = "ended";
  else if (source.kind === "work_progress" || source.kind === "human_message" || source.kind === "agent_assigned") status = "running";
  else {
    status = "paused";
    summary = progress.at(-1)?.summary || raw || "执行中断，尚无完成回执";
  }
  if (!summary || omit(summary) || omit(proposal?.contentText ?? "") ||
    referenced.some(e => meta(e).externalHistory || meta(e).instanceId || store.memory.withdrawnMessage(e))) return;
  const facts = new Map<number, RoomEvent>();
  for (const e of [proposal, ...inputs, ...referenced, ...corrections.slice(-3), ...progress.slice(-2).map(m => get(m.id))]) {
    if (e && e.id !== goal.id && e.id !== source.id) facts.set(e.id, e);
  }
  const failed = milestones.filter(m => m.exitCode !== undefined && m.exitCode !== 0 || m.verdict === "revise");
  for (const m of failed.slice(-2)) {
    const e = get(m.id);
    if (e) facts.set(e.id, e);
  }
  const lesson = technical && result.lesson || statedLesson(summary);
  // 以事件上界还原节点。后台整理期间同一房间可能已派出下一批任务。
  const stages = new Map<string, { done: boolean; goal: string }>();
  const nodeKeys = new Map<string, string>();
  for (const m of milestones) {
    if (!m.nodeId) continue;
    if (m.kind === "agent_assigned" || m.kind === "work_progress") {
      const key = m.planItemKey ?? m.nodeId;
      nodeKeys.set(m.nodeId, key);
      stages.set(key, { done: m.stage === "merged", goal: m.summary });
    } else if (m.kind === "agent_artifact") {
      const step = stages.get(nodeKeys.get(m.nodeId) ?? m.nodeId);
      if (step && !step.done) step.goal += "（已有提交，先核对）";
    }
  }
  const points = [...stages.values()];
  const entry = {
    roomId, workspaceId, taskEventId: goal.id, sourceEventId: source.id, updatedAt: source.createdAt, status,
    goal: compact(proposal?.contentText || goal.contentText, 360), summary: compact(summary, 720),
    cause: lesson.cause && compact(lesson.cause, 320), reuse: lesson.reuse && compact(lesson.reuse, 320),
    attempts: distinct([...failed.map(m => m.kind === "test_result" ? "回归未通过 #" + m.id + "（退出码 " + m.exitCode + "）" : "复核要求修改 #" + m.id + " " + m.summary), ...lesson.attempts ?? []]),
    limitations: distinct([...(technical ? result.limitations ?? [] : []), ...(result.experiment ? [result.experiment.scope] : []), ...lesson.invalidWhen ?? []], 6),
    corrections: distinct(corrections.map(m => m.contentText ?? ""), 3),
    progress: distinct(progress.filter(m => !["merged", "conflict"].includes(m.stage ?? "") && m.summary !== summary).map(m => m.summary), 2),
    evidence: [...facts.values()].slice(-12).map(e => ({ eventId: e.id, label: labels(e) })),
    next: compact(lesson.next || nextSteps[status], 320),
    commit: technical ? result.commit : undefined, tree: technical ? result.snapshot?.worktreeTree : undefined,
    acceptanceRevision: result.acceptanceRevision,
    completed: distinct(points.filter(p => p.done).map(p => p.goal), 8),
    remaining: status === "ended" ? [] : distinct(points.filter(p => !p.done).map(p => p.goal), 8),
  };
  const dependencies = new Set([goal.id, source.id, ...origins, ...facts.keys(), ...corrections.map(e => e.id)]);
  for (const event of facts.values()) {
    const request = meta(event).requestEventId;
    if (request) dependencies.add(request);
  }
  const all = [...dependencies];
  if (!omit(JSON.stringify(entry)) && !all.some(id => store.memory.withdrawnSource(id, true))) {
    store.tasks.save(entry, room.title, all, proposal?.id);
    if (status === "ended") store.tasks.setExcluded(roomId, source.id, true);
  }
}

export class TaskMemoryService {
  private timer?: NodeJS.Immediate;
  private closed = false;

  constructor(private readonly store: Store) {
    store.tasks.onPending = () => this.schedule();
    this.schedule();
  }

  private schedule() {
    this.timer ??= setImmediate(() => {
      this.timer = undefined;
      try { if (this.batch()) this.schedule(); }
      catch (error) { console.warn("整理任务摘要失败，待下次从原件重试", error); }
    });
  }

  private batch() {
    const pending = this.store.tasks.pending(12);
    if (!pending.length) return false;
    this.store.transaction(() => {
      for (const { id, taskId, workspaceId } of pending) {
        const source = this.store.roomEvents.getEvent(workspaceId, id), goal = this.store.roomEvents.getEvent(workspaceId, taskId);
        const room = source && this.store.rooms.getRoom(source.roomId);
        if (room && goal) project(this.store, room, goal, source);
        this.store.tasks.finish(id);
      }
    });
    return pending.length === 12;
  }

  // 仅显式读取需要等索引赶上。历史库迁移按小批次让出事件循环。
  async ready() {
    while (!this.closed && this.batch()) await new Promise<void>(resolve => setImmediate(resolve));
  }

  close() {
    this.closed = true;
    this.store.tasks.onPending = undefined;
    clearImmediate(this.timer);
  }
}
