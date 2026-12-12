import { ArrowUpRight, Check, ChevronRight, Circle, CircleAlert, CircleCheck, GitBranch, GitCommitHorizontal,
  ListChecks, LoaderCircle, MessageCircle, Play, RefreshCw } from "lucide-react";
import { useState } from "react";
import type { ExecutionNode, RoleProfile, RoomProposal } from "@myharness/shared";
import { errorText } from "./api.js";
import type { ProposalView } from "./use-proposal.js";
import { MessageMarkdown } from "./Chat.js";
import { RoleAvatar } from "./Avatar.js";
import { statusLabels, type MessageDraft, type RoomDetail } from "./types.js";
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
      <h2>{author?.displayName ?? "团队"} 的方案</h2>
      <button type="button" className="mh-progress-link" onClick={() => onLocateEvent(proposal.eventId)}>查看原文 <ArrowUpRight size={14} /></button>
    </header>
    {outline ? <>
      <p className="mh-plan-headline">{headline}</p>
      <ol className="mh-plan-steps">{steps.map((label, i) => <li key={i}>{label.replace(/[。；]$/u, "")}</li>)}</ol>
      <details><summary>展开方案详情</summary><MessageMarkdown text={summary} /></details>
    </> : <div className="mh-plan-text"><MessageMarkdown text={summary} /></div>}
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
      {!selected && proposal.targetIssue && <p role="status">{proposal.targetIssue}</p>}
      <button type="button" className="button primary" onClick={execute} disabled={busy || pending || !selected}>
        <Play size={14} />{pending ? "正在交给 Astra…" : "按方案执行"}
      </button>
      {error && <p className="mh-inspector-error" role="alert">{error}</p>}
    </div>
  </section>;
}

const phases = { understand: "分析与方案", implement: "实现与整合", verify: "回归验证", audit: "独立审查", accept: "Astra 验收", communicate: "整理结论" };
const stages = { queued: "排队中", running: "进行中", committed: "待整合", merged: "已整合", conflict: "解决冲突", interrupted: "中断", failed: "失败" };

function Work({ room, roles, busy, onResume, onDiff, onNode, onLocateEvent }: ProgressProps) {
  const state = room.taskState;
  const org = state.organization!;
  const engine = org.engineering;
  const result = engine?.result;
  const workers = org.nodes.filter(node => node.planItemKey);
  const integrated = new Set(workers.filter(node => node.workerStage === "merged").map(node => node.planItemKey));
  const completed = integrated.size;
  const paused = ["paused", "interrupted_on_restart", "awaiting_approval"].includes(room.status);
  const done = org.phase === "done";
  const current = engine ? phases[engine.stage] : statusLabels[room.status];
  const title = org.decision ? "需要你决定" : paused ? "执行已暂停" : done ? "已完成" : current;
  const branch = org.target?.defaultBranch;
  const base = state.baseCommitSha ?? org.target?.head;
  const stopReason = state.pauseReason;
  const decision = org.decision;
  const audit = engine?.audit;
  const source = org.conversationPlanEventId ?? state.taskSourceEventId;
  const latestMaterial = org.materialEventIds?.at(-1);
  return <section className="mh-current-work" aria-label="当前任务">
    <header className="mh-progress-heading">
      {done ? <CircleCheck size={18} /> : paused ? <CircleAlert size={18} /> : <ListChecks size={18} />}
      <h2>{title}</h2>
      {source && <button type="button" className="mh-progress-link" onClick={() => onLocateEvent(source)}>
        {org.conversationPlanEventId ? "查看方案" : "查看委托"} <ArrowUpRight size={14} /></button>}
    </header>
    {!decision && paused && <p>{stopReason === "Turn stopped by operator" || stopReason === "Stopped by operator"
      ? "你已停止上一轮。" : stopReason ?? current}</p>}
    {paused && !decision && !room.archivedAt && !state.processCheck && <button type="button" className="button primary"
      disabled={busy || room.hasActiveJob} onClick={onResume}><Play size={14} />继续主任务</button>}
    {result ? <><MessageMarkdown text={result.summary} />
      {result.limitations.map((item, index) => <p key={index} className="mh-pending-coverage">未覆盖 · {item}</p>)}</>
      : org.briefing ? <MessageMarkdown text={org.briefing.summary} />
        : <p className="mh-work-goal">{engine?.acceptance.join(" · ") || org.assignment?.goal || org.request}</p>}
    {(branch || base) && <div className="mh-work-branch"><GitBranch size={14} /><span>{branch ?? "任务基线"}</span>
      {base && <code title={base}>{base.slice(0, 8)}</code>}</div>}
    {latestMaterial && <button type="button" className="mh-progress-link" onClick={() => onLocateEvent(latestMaterial)}>
      查看最近补充 <ArrowUpRight size={14} /></button>}
    {workers.length > 0 && <>
      <div className="mh-progress-heading"><h3>任务分工</h3><span>已整合 {completed} / {workers.length}</span></div>
      <progress value={completed} max={workers.length} aria-label="子任务整合进度" />
      <ul className="mh-work-items">{workers.map(node => {
        const stage = node.workerStage ?? "queued";
        const waiting = node.dependsOn?.filter(key => !integrated.has(key));
        const Icon = stage === "merged" ? Check : stage === "running" ? LoaderCircle :
          stage === "failed" || stage === "conflict" ? CircleAlert : Circle;
        return <li key={node.id}><button type="button" data-stage={stage} onClick={() => onNode(node)}>
          <Icon size={14} /><span><strong>{node.goal ?? node.planItemKey}</strong>
            <small>@{roles.find(role => role.id === node.roleId)?.handle ?? "agent"} · {stages[stage]}
              {!!waiting?.length && " · 等待 " + waiting.join("、")}</small></span>
          <ChevronRight size={14} />
        </button></li>;
      })}</ul>
    </>}
    {(org.evidence || audit || state.finalCommitSha) && <div className="mh-work-evidence">
      <div className="mh-progress-heading"><h3>验证与交付</h3>
        <button type="button" className="mh-progress-link" onClick={onDiff}>查看变更<ChevronRight size={14} /></button>
      </div>
      {org.evidence && <div><span>回归验证</span><strong>{org.evidence.exitCode === 0 ? "通过" : "失败"}</strong></div>}
      {audit && <details><summary>独立审查 · {audit.verdict === "pass" ? "通过" : "需修订"}</summary>
        <p>{audit.summary}</p>
        {(["functional", "quality", "performance"] as const).map(key => <p key={key}>
          {{ functional: "功能", quality: "工程质量", performance: "性能" }[key]} · {audit.coverage[key].status === "unverified" && "未验证 · "}
          {audit.coverage[key].detail}</p>)}
      </details>}
      {state.finalCommitSha && <div><span>{state.deliveredTaskSha === state.finalCommitSha ? "已合入" : "本地提交"}</span>
        <code><GitCommitHorizontal size={14} /> {state.finalCommitSha.slice(0, 9)}</code></div>}
    </div>}
  </section>;
}

export function RoomProgress(props: ProgressProps) {
  const { room, roles, busy, onLocateEvent, onParticipant } = props;
  const org = room.taskState.organization;
  const { proposal, error, loading, reload } = props.plan;
  const partners = [room.taskState.team?.astraRoleId, room.taskState.team?.neonRoleId]
    .map(id => roles.find(role => role.id === id)).filter(role => role !== undefined);
  return <div className="mh-progress">
    {error && <p className="mh-inspector-error" role="alert">{error} <button type="button" className="mh-progress-link" onClick={reload}>重试</button></p>}
    {loading ? <p className="mh-inspector-empty" role="status">正在核对当前方案…</p>
      : proposal ? <Plan proposal={proposal} plan={props.plan} busy={busy || !!room.queue?.length} key={proposal.eventId}
        roles={roles} onSend={props.onSend} onLocateEvent={onLocateEvent} />
      : org && !(org.phase === "neon" && room.status === "paused" && room.displayState?.status === "discussing")
        ? <Work {...props} /> : <div className="mh-progress-heading">
        <MessageCircle size={17} /><h2>{room.hasActiveJob ? "正在对话" : "当前对话"}</h2>
      </div>}
    {partners.length > 0 && <section aria-label="角色与会话" className="mh-progress-roles">
      <h3>角色与会话</h3>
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
    </section>}
  </div>;
}
