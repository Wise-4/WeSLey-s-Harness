import { ArrowUpRight, Check, ChevronRight, Circle, CircleAlert, CircleCheck, GitBranch, GitCommitHorizontal, GitMerge,
  ListChecks, LoaderCircle, MessageCircle, Play, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import type { ExecutionNode, RoleProfile, RoomProposal } from "@myharness/shared";
import { errorText } from "./api.js";
import type { ProposalView } from "./use-proposal.js";
import { MessageMarkdown } from "./Chat.js";
import { RoleAvatar } from "./Avatar.js";
import { statusLabels, type ConfigOption, type MessageDraft, type RoomDetail } from "./types.js";
import "./progress.css";

interface ProgressProps {
  plan: ProposalView;
  room: RoomDetail;
  roles: RoleProfile[];
  busy: boolean;
  onLocateEvent(id: number): void;
  onSend(draft: MessageDraft): Promise<void>;
  onResume(): void;
  onDiff(): void;
  onDelivery?(): void;
  onNode(node: ExecutionNode): void;
  onParticipant(roleId: string): void;
}

function Plan({ proposal, plan, busy, roles, onSend, onLocateEvent }: Pick<ProgressProps, "plan" | "busy" | "roles" | "onSend" | "onLocateEvent"> & {
  proposal: RoomProposal;
}) {
  const { selected, reload } = plan;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const author = roles.find(role => role.id === proposal.roleId);
  const summary = proposal.summary;
  const steps = [...summary.matchAll(/^\s*\d+[.、)]\s*\*\*([^*\n]+)\*\*/gmu)].map(match => match[1]!);
  const headline = summary.match(/^\*\*([^*\n]+)\*\*/mu)?.[1];
  const outline = steps.length > 1 && headline;
  async function execute() {
    if (!selected || busy || pending) return;
    setPending(true);
    setError("");
    try {
      await onSend({ mode: "work", text: "按第 " + proposal.seq + " 条方案执行，目标分支 " + selected.branch,
        requestId: "proposal:" + proposal.eventId + ":" + selected.head, proposal: { eventId: proposal.eventId, ...selected } });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }
  return <section aria-label="待执行方案" className="mh-plan">
    <header className="mh-progress-heading">
      <RoleAvatar role={author} size="sm" />
      <h2>{author?.displayName ?? "团队"} 的方案</h2><span className="mh-proposal-seq">#{proposal.seq}</span>
      <button type="button" className="mh-progress-link" onClick={() => onLocateEvent(proposal.eventId)}>查看原文 <ArrowUpRight size={14} /></button>
    </header>
    <div className="mh-plan-content">
    {outline ? <>
      <p className="mh-plan-headline">{headline}</p>
      <ol className="mh-plan-steps">{steps.map((label, i) => <li key={i}>{label.replace(/[。；]$/u, "")}</li>)}</ol>
      <details><summary>展开方案详情</summary><MessageMarkdown text={summary} /></details>
    </> : <div className="mh-plan-text"><MessageMarkdown text={summary} /></div>}
    </div>
    <div className="mh-plan-start">
      <div className="mh-progress-heading">
        <label htmlFor="mh-plan-branch">执行基线</label>
        <button type="button" className="mh-progress-link" onClick={reload} disabled={busy || pending}>
          <RefreshCw size={12} /> 刷新分支
        </button>
      </div>
      <div className="mh-plan-picker"><GitBranch size={15} />
        <select id="mh-plan-branch" value={selected?.branch ?? ""} disabled={!proposal.branches.length || pending}
          onChange={event => { plan.select(proposal.eventId, event.target.value); setError(""); }}>
          <option value="" disabled>选择目标分支</option>
          {proposal.branches.map(item => <option value={item.branch} key={item.branch}>{item.branch}</option>)}
        </select>
        {selected && <code title={selected.head}>{selected.head.slice(0, 8)}</code>}
      </div>
      {selected ? <p className="mh-plan-scope">Astra 会在独立工作树中执行。合入目标分支前需要你确认。</p>
        : <p className="mh-pending-coverage" role="status">{proposal.targetIssue ?? "选好目标分支后才能执行。"}</p>}
      <button type="button" className="button primary" onClick={execute} disabled={busy || pending || !selected}>
        <Play size={14} />{pending ? "正在交给 Astra…" : "按方案执行"}
      </button>
      {error && <p className="mh-inspector-error" role="alert">{error}</p>}
    </div>
  </section>;
}

const phases = { understand: "分析与方案", implement: "实现与整合", verify: "回归验证", audit: "独立审查", accept: "Astra 验收", communicate: "整理结论" };
const stages = { queued: "排队中", running: "进行中", committed: "待整合", merged: "已整合", conflict: "存在冲突", interrupted: "中断", failed: "失败" };
const coverage = { functional: "功能", quality: "工程质量", performance: "性能" };
const verdict = { passed: "已通过", not_applicable: "不适用", unverified: "未验证" };

function Assignments({ nodes, roles, integrated, onNode }: {
  nodes: ExecutionNode[]; roles: RoleProfile[]; integrated: Set<string | undefined>; onNode(node: ExecutionNode): void;
}) {
  const goals = new Map(nodes.map(node => [node.planItemKey, node.goal]));
  return <ul className="mh-work-items">{nodes.map(node => {
    const stage = node.workerStage ?? "queued";
    const waiting = node.dependsOn?.filter(key => !integrated.has(key)).map(key => goals.get(key) ?? key);
    const Icon = stage === "merged" ? Check : stage === "running" ? LoaderCircle :
      stage === "failed" || stage === "conflict" ? CircleAlert : Circle;
    return <li key={node.id}><button type="button" data-stage={stage} onClick={() => onNode(node)}>
      <Icon size={15} /><span><strong>{node.goal ?? node.planItemKey}</strong>
        <small>@{roles.find(role => role.id === node.roleId)?.handle ?? "agent"} · {stages[stage]}
          {!!waiting?.length && " · 等待 " + waiting.join("、")}</small></span>
      <ChevronRight size={14} />
    </button></li>;
  })}</ul>;
}

function Work({ room, roles, busy, onResume, onDiff, onDelivery, onNode, onLocateEvent }: ProgressProps) {
  const state = room.taskState;
  const org = state.organization!;
  const engine = org.engineering;
  const result = engine?.result;
  const workers = org.nodes.filter(node => node.planItemKey);
  const integrated = new Set(workers.filter(node => node.workerStage === "merged").map(node => node.planItemKey));
  const assignments = <Assignments nodes={workers} roles={roles} integrated={integrated} onNode={onNode} />;
  const conflicts = workers.filter(node => node.workerStage === "conflict");
  const paused = ["paused", "interrupted_on_restart", "awaiting_approval"].includes(room.status) && org.phase !== "done";
  const done = org.phase === "done";
  const current = engine ? phases[engine.stage] : statusLabels[room.status];
  const decision = org.decision;
  const title = decision ? "需要你决定" : paused ? result ? "结论已保存，简报中断" : "主任务已暂停"
    : done ? result?.kind === "change" ? "改动已验收" : "已完成" : current;
  const source = org.conversationPlanEventId ?? state.taskSourceEventId;
  const branch = org.target?.defaultBranch ?? (result?.commit && state.deliveryTarget?.defaultBranch);
  const base = org.target?.head ?? (org.evidence && state.baseCommitSha);
  const audit = engine?.audit;
  const latestMaterial = org.materialEventIds?.at(-1);
  const reviewer = audit && org.nodes.find(node => node.id === audit.nodeId);
  const models = useMemo(() => {
    const observed = new Map<string, string>();
    if (audit) for (const event of room.events) {
      if (event.kind !== "agent_message") continue;
      const data = event.payload as { nodeId?: string; configOptions?: ConfigOption[] } | undefined;
      if (!data?.nodeId) continue;
      const value = data.configOptions?.find(o => o.key === "model")?.currentValue;
      if (typeof value === "string") observed.set(data.nodeId, value);
    }
    return observed;
  }, [audit, room.events]);
  const model = reviewer && models.get(reviewer.id);
  const reviewerHandle = reviewer && roles.find(role => role.id === reviewer.roleId)?.handle;
  const sameModel = model && (workers.some(node => models.get(node.id) === model)
    ? "与实现者同模型" : reviewer.parentId && model === models.get(reviewer.parentId) ? "与主脑同模型" : undefined);
  const commit = result?.commit;
  const delivered = !!commit && state.deliveredTaskSha === commit;
  const summary = result?.summary ?? org.briefing?.summary;
  const acceptance = engine?.acceptance ?? [];
  const stopReason = state.pauseReason;
  const next = decision ? "请在对话中选择方案，Astra 会沿用已有结果。" : paused || done ? undefined
    : conflicts.length ? `${conflicts.length} 项存在冲突。Astra 负责整合，完成后重新验证。`
    : engine?.stage === "implement" && workers.length > integrated.size ? "整合完成后会对整体改动做回归验证。"
    : engine?.stage === "verify" ? "回归通过后，由独立会话审查同一份改动。"
    : engine?.stage === "audit" ? "独立核对功能、工程质量和性能，再交给 Astra 验收。" : undefined;
  return <section className="mh-current-work" aria-label="当前任务">
    <header className="mh-progress-heading" data-tone={paused || decision ? "warning" : undefined}>
      {done ? <CircleCheck size={18} /> : paused ? <CircleAlert size={18} /> : <ListChecks size={18} />}
      <h2>{title}</h2>
      {source && <button type="button" className="mh-progress-link" onClick={() => onLocateEvent(source)}>
        {org.conversationPlanEventId ? "查看方案" : "查看委托"} <ArrowUpRight size={14} /></button>}
    </header>
    {paused && !decision && <p className="mh-pending-coverage">{stopReason === "Turn stopped by operator" || stopReason === "Stopped by operator"
      ? "你已停止上一轮。" : stopReason ?? current}</p>}
    {paused && !decision && !room.archivedAt && !state.processCheck && <button type="button" className="button secondary"
      disabled={busy || room.hasActiveJob} onClick={onResume}><Play size={14} />{result ? "只重试简报" : "继续主任务"}</button>}
    {summary ? <div className="mh-work-summary"><MessageMarkdown text={summary} /></div>
      : <p className="mh-work-goal">{acceptance[0] || org.assignment?.goal || org.request}</p>}
    {acceptance.length > 1 && <details><summary>查看 {acceptance.length} 项验收条件</summary>
      <ol>{acceptance.map((item, i) => <li key={i}>{item}</li>)}</ol>
    </details>}
    {(branch || base) && <div className="mh-work-branch"><GitBranch size={14} /><span>{branch ?? "任务基线"}</span>
      {base && <code title={base}>{base.slice(0, 8)}</code>}</div>}
    {next && <p className="mh-work-next" data-warning={!!conflicts.length || !!decision || undefined}>{next}</p>}
    {latestMaterial && <button type="button" className="mh-progress-link" onClick={() => onLocateEvent(latestMaterial)}>
      查看最近补充 <ArrowUpRight size={14} /></button>}
    {!done && workers.length > 0 && <div className="mh-progress-section">
      <div className="mh-progress-heading"><h3>任务分工</h3><span>已整合 {integrated.size} / {workers.length}</span></div>
      <progress value={integrated.size} max={workers.length} aria-label="子任务整合进度" />
      {assignments}
    </div>}
    {(org.evidence || audit || result) && <div className="mh-work-evidence">
      <div className="mh-progress-heading"><h3>{commit ? "验证与交付" : "验证依据"}</h3>
        {org.evidence && <button type="button" className="mh-progress-link" onClick={onDiff}>查看变更<ChevronRight size={14} /></button>}
      </div>
      {org.evidence && <div><span>回归验证</span><strong data-passed={org.evidence.exitCode === 0}>{org.evidence.exitCode === 0 ? "通过" : "失败"}</strong></div>}
      {audit && <details className="mh-audit-record">
        <summary>独立审查 · {audit.verdict === "pass" ? "通过" : "需修订"}{sameModel && " · " + sameModel}</summary>
        {reviewerHandle && <small>@{reviewerHandle} · 独立会话 </small>}{model && <code>{model}</code>}
        <p>{audit.summary}</p>
        {(["functional", "quality", "performance"] as const).map(key => <p key={key}>
          {coverage[key]} · {verdict[audit.coverage[key].status]}<br />{audit.coverage[key].detail}</p>)}
      </details>}
      {result?.limitations.map((item, index) => <p key={index} className="mh-pending-coverage">未验证 · {item}</p>)}
      {result && <div className="mh-evidence-links">{result.evidenceEventIds.map((id, i) =>
        <button type="button" className="mh-progress-link" key={id} onClick={() => onLocateEvent(id)}>
          {commit && i < 2 ? i === 0 ? "回归原文" : "审查原文" : "证据 " + (i + 1)}<ArrowUpRight size={13} />
        </button>)}</div>}
      {commit && <div><span>{delivered ? "已合入" : "本地提交"}</span>
        <code title={commit}><GitCommitHorizontal size={14} /> {commit.slice(0, 9)}</code></div>}
      {!delivered && commit && commit === state.finalCommitSha && onDelivery && <button type="button" className="button primary"
        onClick={onDelivery} disabled={busy || room.hasActiveJob}><GitMerge size={15} />预检合入目标分支</button>}
    </div>}
    {done && workers.length > 0 && <details className="mh-work-history">
      <summary>任务分工 · 已整合 {integrated.size} / {workers.length}</summary>
      {assignments}
    </details>}
  </section>;
}

export function RoomProgress(props: ProgressProps) {
  const { room, roles, busy, onLocateEvent, onParticipant } = props;
  const org = room.taskState.organization;
  const { proposal, error, loading, reload } = props.plan;
  const { finalCommitSha, deliveredTaskSha, deliveryTarget } = room.taskState;
  const pendingDelivery = finalCommitSha && finalCommitSha !== deliveredTaskSha && finalCommitSha !== org?.engineering?.result?.commit;
  const partners = [...new Set([room.taskState.team?.astraRoleId, room.taskState.team?.neonRoleId, room.conversationRoleId])]
    .map(id => roles.find(role => role.id === id)).filter(role => role !== undefined);
  return <div className="mh-progress">
    {error && <p className="mh-inspector-error" role="alert">{error} <button type="button" className="mh-progress-link" onClick={reload}>重试</button></p>}
    {loading ? <p className="mh-inspector-empty" role="status">正在核对当前方案…</p>
      : proposal ? <Plan proposal={proposal} plan={props.plan} busy={busy || !!room.hasActiveJob || !!room.queue?.length} key={proposal.eventId}
        roles={roles} onSend={props.onSend} onLocateEvent={onLocateEvent} />
      : org && !(org.phase === "neon" && room.status === "paused" && room.displayState?.status === "discussing")
        ? <Work {...props} /> : <div className="mh-progress-heading">
        <MessageCircle size={17} /><h2>{room.hasActiveJob ? "正在对话" : "当前对话"}</h2>
      </div>}
    {pendingDelivery && <section className="mh-progress-section" aria-label="之前的交付">
      <div className="mh-progress-heading"><h3>上次验收通过，待合入</h3>
        <button type="button" className="mh-progress-link" onClick={props.onDiff}>查看变更<ChevronRight size={14} /></button>
      </div>
      <div className="mh-work-branch"><GitBranch size={14} /><span>{deliveryTarget?.defaultBranch ?? "原交付目标"}</span>
        <code title={finalCommitSha}>{finalCommitSha.slice(0, 9)}</code></div>
      {props.onDelivery && <button className="button secondary" type="button" disabled={busy || room.hasActiveJob}
        onClick={props.onDelivery}>预检上次交付</button>}
    </section>}
    {partners.length > 0 && <details className="mh-progress-roles" open={!proposal && !org || undefined}>
      <summary>角色与会话 <span>{partners.length}</span></summary>
      {partners.map(role => {
        const entry = room.agentParticipants?.find(p => p.roleId === role.id);
        const live = room.activeRoleIds?.includes(role.id);
        return <button type="button" key={role.id} onClick={() => onParticipant(role.id)}>
          <RoleAvatar role={role} size="sm" active={live} />
          <span><strong>{role.displayName}</strong><small>{role.handle && "@" + role.handle}{!!entry?.turns && " · " + entry.turns + " 轮"}</small></span>
          <small>{live ? "运行中" : room.conversationRoleId === role.id ? "当前对话" : ""}</small>
          <ChevronRight size={15} />
        </button>;
      })}
    </details>}
  </div>;
}
