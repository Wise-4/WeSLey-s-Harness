import { ArrowUpRight, Check, ChevronRight, Circle, CircleAlert, CircleCheck, FileCode2, GitBranch, GitBranchPlus, GitCommitHorizontal, GitMerge,
  History, ListChecks, LoaderCircle, MessageCircle, Play, RefreshCw, ShieldCheck } from "lucide-react";
import { useMemo, useState } from "react";
import { acceptanceStageLabels, acceptanceStatusLabels, normalizeAcceptance } from "@myharness/shared";
import type { ExecutionNode, RoleProfile, RoomAcceptanceView, RoomProposal, WorkMilestone, TurnTiming, WorkContextDelivery } from "@myharness/shared";
import type { RoomDirectory } from "../shared/use-room-directory.js";
import { errorText } from "../shared/api.js";
import type { ProposalView } from "../shared/use-proposal.js";
import { firstMessageLine, MessageMarkdown } from "../chat/MessageMarkdown.js";
import { RoleAvatar } from "../shared/Avatar.js";
import { LiveElapsed } from "../shared/ActivityRail.js";
import { latestReceipt, latestTool, liveStatus } from "./work-progress.js";
import { Review } from "./Review.js";
import { AcceptanceChecklist } from "./AcceptanceChecklist.js";
import { ExternalSession } from "./ExternalSession.js";
import { progressLabel, statusLabels, type ConfigOption, type MessageDraft, type RoomDetail } from "../shared/types.js";
import "../styles/progress.css";

interface ProgressProps {
  timeline: boolean;
  milestones: RoomDirectory<WorkMilestone>;
  onTimeline(show: boolean): void;
  plan: ProposalView;
  room: RoomDetail;
  roles: RoleProfile[];
  busy: boolean;
  onLocateEvent(id: number): void;
  onSend(draft: MessageDraft): Promise<void>;
  onResume(): void;
  onEndTask(): void;
  onDiff(): void;
  onRecords(): void;
  onDelivery?(): void;
  onNode(node: ExecutionNode): void;
  onParticipant(roleId: string): void;
  onModel(roleId: string): void;
}

function Plan({ proposal, plan, busy, roles, room, onSend, onLocateEvent, onEndTask }: Pick<ProgressProps, "plan" | "busy" | "roles" | "room" | "onSend" | "onLocateEvent" | "onEndTask"> & {
  proposal: RoomProposal;
}) {
  const { selected, source, create, reload } = plan;
  const chooseOption = (proposal.options?.length ?? 0) > 1;
  const branchDraft = useMemo(() => crypto.randomUUID(), [proposal.eventId, source?.branch, source?.head, create, plan.name]);
  const handle = (id:string) => "@" + (roles.find(r=>r.id===id)?.handle ?? "角色已移除");
  const assigned = proposal.delegation;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const author = roles.find(role => role.id === proposal.roleId);
  const summary = proposal.summary;
  const steps = [...summary.matchAll(/^\s*\d+[.、)]\s*\*\*([^*\n]+)\*\*/gmu)].map(match => match[1]!);
  const headline = summary.match(/^\*\*([^*\n]+)\*\*/mu)?.[1];
  const outline = steps.length > 1 && headline;
  async function execute() {
    if (!selected || busy || pending || chooseOption) return;
    setPending(true);
    setError("");
    try {
      const target = selected.newBranch ? "从 " + selected.branch + " 创建新分支 " + selected.newBranch : "目标分支 " + selected.branch;
      await onSend({ mode: "work", text: "按第 " + proposal.seq + " 条方案执行，" + target,
        requestId: selected.newBranch || proposal.newBranch ? branchDraft : "proposal:" + proposal.eventId + ":" + selected.head,
        proposal: { eventId: proposal.eventId, version: proposal.version, selectedOptionId: proposal.selectedOptionId, ...selected } });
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
    {proposal.requireExplicitReview && <p className="mh-work-next" data-warning role="status">
      这是本房间接手前的方案。请核对原文和执行基线，再决定是否执行。
    </p>}
    {headline && <p className="mh-plan-headline">{headline}</p>}
    {assigned && <div className="mh-assignees">
      {!!assigned.workerRoleIds.length && <span>{assigned.workerRoleIds.map(handle).join("、")} 实现</span>}
      {assigned.reviewerRoleId && <span>{handle(assigned.reviewerRoleId)} 独立审查</span>}
    </div>}
    {outline ? <>
      <ol className="mh-plan-steps">{steps.map((label, i) => <li key={i}>{label.replace(/[。；]$/u, "")}</li>)}</ol>
      <details><summary>展开方案详情</summary><MessageMarkdown text={summary} /></details>
    </> : summary.length > 260 ? <details><summary>{firstMessageLine(summary).slice(0,80)}… 展开方案</summary>
      <MessageMarkdown text={summary} /></details> : <div className="mh-plan-text"><MessageMarkdown text={headline ? summary.replace(/^\*\*[^*\n]+\*\*\s*/u, "") : summary} /></div>}
    </div>
    <div className="mh-plan-start">
      <div role="group" aria-label="交付方式" className="mh-target-tabs">
        <button type="button" disabled={pending} aria-pressed={create} onClick={() => {plan.setCreate(true);setError("");}}>
          <GitBranchPlus size={15}/>新建分支</button>
        <button type="button" disabled={pending} aria-pressed={!create} onClick={() => {plan.setCreate(false);setError("");}}>
          <GitMerge size={15}/>已有分支</button>
      </div>
      <div className="mh-progress-heading">
        <label htmlFor="mh-plan-branch">{create ? "从这个分支创建" : "执行基线"}</label>
        <button type="button" className="mh-progress-link" onClick={reload} disabled={busy || pending}>
          <RefreshCw size={12} /> 刷新分支
        </button>
      </div>
      <div className="mh-plan-picker"><GitBranch size={15} />
        <select id="mh-plan-branch" value={source?.branch ?? ""} disabled={!plan.options.length || pending}
          onChange={event => { plan.select(event.target.value); setError(""); }}>
          <option value="" disabled>{create ? "选择起点" : "选择目标分支"}</option>
          {plan.options.map(item => <option value={item.branch} key={item.branch}>{item.branch}</option>)}
        </select>
        {source && <code title={source.head}>{source.head.slice(0, 8)}</code>}
      </div>
      {create && <>
        <div className="mh-progress-heading">
          <label htmlFor="mh-new-branch">新分支名称</label>
          {proposal.newBranch && <button type="button" className="mh-progress-link" onClick={plan.reset}>恢复方案值</button>}
        </div>
        <div className="mh-plan-picker"><GitBranchPlus size={15}/>
          <input id="mh-new-branch" spellCheck={false} disabled={pending} value={plan.name} placeholder="feat/…"
            aria-invalid={!!plan.issue} onChange={e=>{plan.setName(e.target.value);setError("");}}/>
        </div>
        {plan.issue && <p className="mh-inspector-error" role="alert">{plan.issue}</p>}
      </>}
      {!source && <p className="mh-pending-coverage" role="status">{proposal.targetIssue ?? "请先选择分支。"}</p>}
      {source && plan.warning && <label className="mh-target-warning"><input type="checkbox" checked={plan.checked}
        onChange={e=>plan.confirm(e.target.checked)} />{plan.warning} 已核对</label>}
      {source && !plan.issue && <div className="mh-target-summary">
        <strong><GitMerge size={14}/> 验收后仅交付到</strong><code>{create ? plan.name : source.branch}</code>
        <p>{create ? "独立工作树，原分支保持不变。" : "在隔离任务树中实现。"}合入需另行确认，不推送。</p>
      </div>}
      {chooseOption && <p className="mh-pending-coverage">请在对话里指明要执行的选项。</p>}
      <button type="button" className="button primary" onClick={execute} disabled={busy || pending || !selected || chooseOption}>
        <Play size={14} />{pending ? "正在交给 Astra…" : create ? "创建分支并执行" : "按方案执行"}
      </button>
      <button className="mh-end-task" type="button" disabled={pending} onClick={onEndTask}>
        {room.taskState.organization && room.taskState.organization.phase !== "done" ? "结束任务" : "撤回方案"}
      </button>
      {error && <p className="mh-inspector-error" role="alert">{error}</p>}
    </div>
  </section>;
}

const phases = { understand: "分析与方案", implement: "实现与整合", verify: "回归验证", audit: "独立审查", accept: "Astra 验收", communicate: "整理结论" };
const mainlineStages: Record<string, string> = { ...phases, ...statusLabels, astra: "分析与方案", review: "复核", decision: "待决定", done: "已完成", archived: "已归档" };
const stages = { queued: "排队中", running: "进行中", committed: "待整合", merged: "已整合", conflict: "存在冲突", interrupted: "中断", failed: "失败" };
const coverage = { functional: "功能", quality: "工程质量", performance: "性能" };
const verdict = { passed: "已通过", not_applicable: "不适用", unverified: "未验证" };

function acceptanceProgress(view: RoomAcceptanceView, done: boolean) {
  const counts = view.stages.map(stage => acceptanceStageLabels[stage.stage] + " " + stage.passed + "/" + stage.total);
  const localDone = done && !view.summary.blocked && view.structured && view.summary.localTotal > 0 &&
    view.summary.localPassed === view.summary.localTotal;
  const firstLater = view.rows.find(row => row.stage !== "local" && row.status !== "passed");
  const pending = view.rows.filter(row => row.status !== "passed");
  const first = pending.find(row => row.stage === "local" && row.status === "failed")
    ?? pending.find(row => row.stage === "local" && row.status === "pending")
    ?? pending.find(row => row.stage === "local")
    ?? pending[0];
  const gap = first ? acceptanceStatusLabels[first.status] + " · " + (first.item.length > 30 ? first.item.slice(0, 30) + "…" : first.item) : undefined;
  if (localDone && firstLater) {
    const rest = view.stages.filter(stage => stage.stage !== "local")
      .map(stage => acceptanceStageLabels[stage.stage] + " " + stage.passed + "/" + stage.total);
    return { text: "本地完成（" + view.summary.localPassed + "/" + view.summary.localTotal + "）" + (rest.length ? " · " + rest.join(" · ") : ""),
      gap, localOnlyComplete: true };
  }
  return { text: counts.join(" · "), gap, localOnlyComplete: false };
}

const milestoneTime = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

function milestoneTitle(item: WorkMilestone) {
  switch (item.kind) {
    case "human_message": return item.id === item.taskSourceEventId ? "原始委托" : "用户补充与决定";
    case "decision_requested": return "请求拍板";
    case "work_proposed": return "确认的方案";
    case "agent_assigned": return "分派任务";
    case "work_inputs_bound": return "确定执行基线";
    case "work_progress": return progressLabel(item.stage);
    case "agent_artifact": return "子任务产出";
    case "test_result": return item.exitCode === 0 ? "验证通过" : "验证未通过";
    case "work_audit":
      if (item.stage === "proposal_review") return "方案复核";
      if (item.stage === "condition_check") return "条件核对";
      if (item.stage === "review_resolution") {
        if (item.verdict === "adopt") return "复核采纳";
        if (item.verdict === "reject") return "复核驳回";
        return item.verdict === "insufficient" ? "复核证据不足" : "定向复核";
      }
      return item.verdict === "pass" ? "审查通过" : "审查要求修订";
    case "technical_result": return "技术结论";
    case "commit_created": return "提交到本地";
    case "briefing": return "答复";
    default: return "原始记录";
  }
}

function WorkTimeline({ milestones, onLocateEvent }: Pick<ProgressProps, "milestones" | "onLocateEvent">) {
  const { items, failed, ready, request } = milestones;
  return <>
    {failed ? <p role="alert" className="mh-inspector-error">时间线加载失败 <button type="button" className="mh-progress-link" onClick={request}>重试</button></p>
      : !ready ? <p role="status" className="mh-inspector-empty">正在读取任务记录…</p>
      : !items.length && <p className="mh-inspector-empty">这次委托还没有记录。</p>}
    <ol className="mh-task-timeline" aria-label="本次委托的时间线">
      {items.toReversed().map(item => <li key={item.id}>
        <button type="button" onClick={() => onLocateEvent(item.id)} title="定位到这条原始记录"
          data-warning={item.stage === "conflict" || item.verdict === "revise" ||
            item.stage === "review_resolution" && item.verdict !== "adopt" ||
            item.exitCode !== undefined && item.exitCode !== 0 || undefined}>
          <span><strong>{milestoneTitle(item)}</strong><time title={new Date(item.createdAt).toLocaleString("zh-CN")}>{milestoneTime.format(item.createdAt)}</time>
            <ArrowUpRight size={13} /></span>
          {item.summary && <span>{firstMessageLine(item.summary)}</span>}
          {item.tree && <code title={item.tree}>树 {item.tree.slice(0, 9)}</code>}
        </button>
      </li>)}
    </ol>
  </>;
}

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

function Activity({ room, roles, onRecords }: Pick<ProgressProps,"room"|"roles"|"onRecords">) {
  if (!room.liveTurns?.length) return null;
  return <section className="mh-current-activity" aria-label="实时进展">
    {room.liveTurns.slice(0,3).map(turn=>{
      const last = latestTool(turn);
      const summary = turn.hostNotice || last?.title || turn.text?.trim().slice(-110);
      return <button key={turn.turnId} type="button" onClick={onRecords}>
        <span><strong>@{roles.find(role=>role.id===turn.roleId)?.handle ?? "助手"}</strong>
          <span>{liveStatus(turn, last)}</span><span><LiveElapsed startedAt={turn.startedAt}/></span><ChevronRight size={14}/></span>
        {summary && <small>{summary}</small>}
      </button>;
    })}
    {!room.taskState.organization?.decision && !room.taskState.processCheck && room.status!=="paused" &&
      <small>正在处理，无需操作。可随时停止。</small>}
    {room.liveTurns.length>3 && <button type="button" onClick={onRecords}>查看全部 {room.liveTurns.length} 个运行回合</button>}
  </section>;
}

function Work({ room, roles, busy, onModel, onResume, onEndTask, onDiff, onDelivery, onNode, onLocateEvent, timeline, milestones, onTimeline }: ProgressProps) {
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
  const blocked = room.status === "needs_check" || room.status === "stopping";
  const acceptanceView = room.mainlineView?.acceptance;
  const acceptanceBlocked = done && !!acceptanceView?.summary.blocked &&
    (result?.kind === "change" || !!acceptanceView.structured);
  const localOnlyComplete = done && !acceptanceBlocked && !!acceptanceView?.structured && acceptanceView.summary.localTotal > 0 &&
    acceptanceView.summary.localPassed === acceptanceView.summary.localTotal &&
    acceptanceView.rows.some(row => row.stage !== "local" && row.status !== "passed");
  const title = blocked ? statusLabels[room.status] : decision ? "需要你决定" : paused ? result ? "结论已保存，简报中断" : "主任务已暂停"
    : done ? acceptanceBlocked ? "验收未完成" : localOnlyComplete ? "本地完成" : result?.kind === "change" ? "改动已验收" : "已完成" : current;
  const source = org.conversationPlanEventId ?? state.taskSourceEventId;
  const delivery = result?.commit && result.commit === state.finalCommitSha ? state.deliveryTarget : undefined;
  const branch = delivery?.defaultBranch ?? org.target?.defaultBranch;
  const base = org.target?.head ?? (org.evidence && state.baseCommitSha);
  const snapshot = result?.snapshot;
  const evidence = org.evidence && (!snapshot || org.evidence.tree === snapshot.worktreeTree &&
    org.evidence.head === snapshot.head && org.evidence.indexTree === snapshot.indexTree) ? org.evidence : undefined;
  const tree = snapshot?.worktreeTree ?? evidence?.tree;
  const audit = engine?.audit && engine.audit.acceptanceRevision === engine.acceptanceRevision &&
    (!tree || engine.audit.snapshot.worktreeTree === tree && engine.audit.snapshot.head === (snapshot?.head ?? evidence?.head) &&
      engine.audit.snapshot.indexTree === (snapshot?.indexTree ?? evidence?.indexTree)) ? engine.audit : undefined;
  const files = evidence?.files ?? [];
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
  const acceptanceItems = normalizeAcceptance(engine?.acceptance ?? []).map(item => item.item);
  const stopReason = state.pauseReason?.split("\nACP stderr:")[0];
  const failed = paused && org.nodes.findLast(n => n.workerStage === "failed" || n.status === "failed");
  const failureReply = failed && room.events.findLast(e=>e.kind==="agent_message" && e.actorId===failed.roleId &&
    (e.payload as {nodeId?:string})?.nodeId===failed.id);
  const receipt = useMemo(()=>state.taskSourceEventId && !done ? latestReceipt(room.events,state.taskSourceEventId) : undefined,
    [room.events,state.taskSourceEventId,done]);
  const next = blocked ? undefined : decision ? "请在进展里选择方案，Astra 会沿用已有结果。" : paused ? undefined
    : acceptanceBlocked ? acceptanceView?.summary.gap ?? "验收未完成。"
    : done ? delivered ? "已合入目标分支。" : commit && state.finalCommitSha === commit ? "本地提交待合入，先核对下方的验证依据。"
      : result?.limitations[0] ? "未验证 · " + result.limitations[0] : undefined
    : conflicts.length ? `${conflicts.length} 项存在冲突。Astra 负责整合，完成后重新验证。`
    : engine?.stage === "implement" ? "整合完成后会对整体改动做回归验证。"
    : engine?.stage === "verify" ? "回归通过后，由独立会话审查同一份改动。"
    : engine?.stage === "audit" ? "独立核对功能、工程质量和性能，再交给 Astra 验收。"
    : engine?.stage === "accept" ? "Astra 正在核对审查结论与候选版本。"
    : engine?.stage === "understand" ? "先核对问题和验收条件。" : undefined;
  const headingWarning = paused || decision || blocked || acceptanceBlocked;
  const headingDone = done && !localOnlyComplete && !acceptanceBlocked;
  return <section className="mh-current-work" aria-label="当前任务">
    <div className="mh-work-overview">
    <header className="mh-progress-heading" data-tone={headingWarning ? "warning" : headingDone ? "done" : undefined}>
      {headingWarning ? <CircleAlert size={16} /> : headingDone ? <CircleCheck size={16} /> : <ListChecks size={16} />}
      <span>{title}</span>
      {source && <button type="button" className="mh-progress-link" onClick={() => onLocateEvent(source)}>
        {org.conversationPlanEventId ? "查看方案" : "查看委托"} <ArrowUpRight size={14} /></button>}
    </header>
    {paused && !decision && <p className="mh-pending-coverage">{stopReason === "Turn stopped by operator" || stopReason === "Stopped by operator"
      ? "你已停止上一轮。" : stopReason ?? current}</p>}
    {failureReply && failureReply.contentText && <button type="button" className="mh-progress-link mh-failure-reply"
      onClick={()=>onLocateEvent(failureReply.id)}>查看最后答复 #{failureReply.seq} · {firstMessageLine(failureReply.contentText)}</button>}
    {failed && !room.archivedAt && <button type="button" className="mh-progress-link" disabled={busy || room.hasActiveJob}
      onClick={()=>onModel(failed.roleId)}>仅本房间切换 @{roles.find(r=>r.id===failed.roleId)?.handle} 的型号</button>}
    {!done && !room.archivedAt && !blocked && !state.processCheck && <div className="mh-task-actions">
      {paused && !decision && <button type="button" className="button secondary"
        disabled={busy || room.hasActiveJob} onClick={onResume}><Play size={14} />{result ? "只重试简报" : "继续主任务"}</button>}
      {state.taskSourceEventId && <button type="button" className="mh-end-task" disabled={busy || !!engine?.publishing}
        onClick={onEndTask}>{result ? "结束简报" : "结束任务"}</button>}
    </div>}
    {(summary || !state.mainline?.goal) && <h2 className="mh-work-goal">{firstMessageLine(summary || acceptanceItems[0] || org.assignment?.goal || org.request)}</h2>}
    {(branch || base) && <div className="mh-work-branch" aria-label="任务基线">
      <GitBranch size={14} /><span>{branch ?? "任务基线"}</span>
      {base && <code title={base}>{base.slice(0, 8)}</code>}
    </div>}
    {delivery?.version && done && delivery.originalBranch !== branch &&
      <p className="mh-plan-scope">交付目标已从 {delivery.originalBranch} 调整为 {branch}</p>}
    {org.target?.createdFrom && !delivery?.version && <details className="mh-plan-scope">
      <summary>起点 {org.target.createdFrom} · 独立交付目录</summary><code>{org.target.repoRoot}</code>
    </details>}
    {receipt && <button type="button" className="mh-progress-link mh-latest-receipt" onClick={()=>onLocateEvent(receipt.id)}>
      最近回执 · {receipt.label} <code>#{receipt.seq}</code><ArrowUpRight size={13}/>
    </button>}
    {!done && workers.length > 0 && <progress value={integrated.size} max={workers.length} aria-label="子任务整合进度" />}
    {next && <p className="mh-work-next" data-warning={!!conflicts.length || !!decision || next.startsWith("未验证") || undefined}>{next}</p>}
    {state.taskSourceEventId && <div className="mh-work-switch" role="group" aria-label="进展明细">
      <button type="button" aria-pressed={!timeline} onClick={() => onTimeline(false)}><ListChecks size={14}/>任务清单</button>
      <button type="button" aria-pressed={timeline} onClick={() => onTimeline(true)}><History size={14}/>时间线</button>
    </div>}
    </div>
    {timeline ? <WorkTimeline milestones={milestones} onLocateEvent={onLocateEvent} /> : <>
    {latestMaterial && <button type="button" className="mh-progress-link" onClick={() => onLocateEvent(latestMaterial)}>
      查看最近补充 <ArrowUpRight size={14} /></button>}
    {!done && workers.length > 0 && <div className="mh-progress-section">
      <div className="mh-progress-heading"><h3>任务分工</h3><span>已整合 {integrated.size} / {workers.length}</span></div>
      {assignments}
    </div>}
    {(evidence || audit || result) && <div className="mh-work-evidence">
      <div className="mh-progress-heading"><h3>{commit ? "验证与交付" : "验证依据"}</h3>
        {evidence && <button type="button" className="mh-progress-link" onClick={onDiff}>查看变更<ChevronRight size={14} /></button>}
      </div>
      {files.length > 0 && <section className="mh-reviewed-files" aria-label="候选版本的改动文件">
        <header>改动文件 <span>{files.length} 个文件</span></header>
        <ul>{files.slice(0, 3).map(file => <li key={file}>
          <FileCode2 size={14} aria-hidden="true" /><code title={file}>{file}</code>
        </li>)}</ul>
        {files.length > 3 && <button type="button" className="mh-progress-link" onClick={onDiff}>另有 {files.length - 3} 个文件<ChevronRight size={13} /></button>}
      </section>}
      {(evidence || tree || commit) && <dl className="mh-checks">
        {evidence && <div><dt>回归验证</dt><dd><strong data-passed={evidence.exitCode === 0}>
          {evidence.exitCode === 0 ? <CircleCheck size={14} /> : <CircleAlert size={14} />}
          {evidence.exitCode === 0 ? "通过" : "失败"}</strong></dd></div>}
        {tree && <div><dt>验证树</dt><dd><code title={tree}>{tree.slice(0, 9)}</code></dd></div>}
        {commit && <div><dt>{delivered ? "已合入" : "本地提交"}</dt>
          <dd><code title={commit}><GitCommitHorizontal size={14} /> {commit.slice(0, 9)}</code></dd></div>}
      </dl>}
      {audit && <details className="mh-audit-record">
        <summary><ShieldCheck size={15} aria-hidden="true" />独立审查 · {audit.verdict === "pass" ? "通过" : "需修订"}{sameModel && " · " + sameModel}
          <ChevronRight size={14} aria-hidden="true" /></summary>
        {reviewerHandle && <small>@{reviewerHandle} · 独立会话 </small>}{model && <code>{model}</code>}
        <p>{audit.summary}</p>
        {(["functional", "quality", "performance"] as const).map(key => <p key={key}>
          {coverage[key]} · {verdict[audit.coverage[key].status]}<br />{audit.coverage[key].detail}</p>)}
      </details>}
      {result?.limitations.map((item, index) => <p key={index} className="mh-pending-coverage">未验证 · {item}</p>)}
      {result && <div className="mh-evidence-links">
        {result.evidenceEventIds.map((id, i) => <button type="button" className="mh-progress-link" key={id} onClick={() => onLocateEvent(id)}>
          {commit && i < 2 ? i === 0 ? "回归原文" : "审查原文" : "证据 " + (i + 1)}<ArrowUpRight size={13} />
        </button>)}
        {!delivered && commit && commit === state.finalCommitSha && onDelivery && <button type="button" className="button primary"
          onClick={onDelivery} disabled={busy || room.hasActiveJob}><GitMerge size={14} />预检合入目标分支</button>}
      </div>}
    </div>}
    {done && workers.length > 0 && <details className="mh-work-history">
      <summary>任务分工 · 已整合 {integrated.size} / {workers.length}</summary>
      {assignments}
    </details>}
    </>}
  </section>;
}

function RecentReply({ room, onRecords }: Pick<ProgressProps, "room" | "onRecords">) {
  const reply = room.events.findLast(event => {
    if (event.kind !== "agent_message") return false;
    const data = event.payload as {sideDiscussion?:boolean;instanceId?:string;audience?:string}|undefined;
    return data?.sideDiscussion && !data.instanceId && data.audience !== "progress";
  });
  const data = reply?.payload as { timing?:TurnTiming; durationMs?:number; configOptions?:ConfigOption[];
    activity?:{toolCount?:number};contextDelivery?:WorkContextDelivery } | undefined;
  if (!data?.timing || room.hasActiveJob) return null;
  const selected = (key:string) => data.configOptions?.find(option=>option.key===key)?.currentValue;
  const model = selected("model"), effort = selected("effort");
  const { submittedMs, firstTextMs } = data.timing;
  // 首段相对发起时刻，durationMs 从提交给宿主才开始计时。
  const total = data.durationMs === undefined ? undefined : submittedMs + data.durationMs;
  const duration = (ms:number) => ms<1000 ? ms + " ms" : (ms/1000).toFixed(1)+" 秒";
  return <section className="mh-progress-section mh-reply-info" aria-label="最近一轮">
    <header className="mh-progress-heading">
      <h3>最近一轮</h3>
      <button type="button" className="mh-progress-link" onClick={onRecords}>查看记录<ChevronRight size={14} /></button>
    </header>
    {total !== undefined && firstTextMs !== undefined && total > 0 && submittedMs <= firstTextMs && firstTextMs <= total &&
      <div className="mh-reply-time" aria-label="最近一轮耗时分布">
        <div aria-hidden="true">
          <i style={{ flexGrow: submittedMs }} /><i style={{ flexGrow: firstTextMs - submittedMs }} /><i style={{ flexGrow: total - firstTextMs }} />
        </div>
        <span>准备 {duration(submittedMs)}</span><span>等待首段 {duration(firstTextMs - submittedMs)}</span>
        <span>首段后 {duration(total - firstTextMs)}</span>
      </div>}
    <dl>
      {model && <><dt>模型</dt><dd>{model}{effort && " · "+effort}</dd></>}
      {firstTextMs !== undefined && <><dt>首段回复</dt><dd>{duration(firstTextMs)}</dd></>}
      {data.timing.firstToolMs !== undefined && <><dt>首次工具活动</dt><dd>{duration(data.timing.firstToolMs)}</dd></>}
      {data.timing.queueMs !== undefined && <><dt>宿主报告的排队</dt><dd>{duration(data.timing.queueMs)}</dd></>}
      {total !== undefined && <><dt>本轮总用时</dt><dd>{duration(total)}</dd></>}
      {!!data.activity?.toolCount && <><dt>工具调用</dt><dd>{data.activity.toolCount} 次</dd></>}
      {data.contextDelivery?.state === "provided" && data.contextDelivery.eventIds.length > 0 &&
        <><dt>对话上下文</dt><dd>{data.contextDelivery.eventIds.length} 条记录</dd></>}
    </dl>
  </section>;
}

export function RoomProgress(props: ProgressProps) {
  const { room, roles, busy, onLocateEvent, onParticipant } = props;
  const org = room.taskState.organization;
  const { preview, proposal, error, loading, reload, showDetails, setDetails } = props.plan;
  const { finalCommitSha, deliveredTaskSha, deliveryTarget } = room.taskState;
  const pendingDelivery = finalCommitSha && finalCommitSha !== deliveredTaskSha && finalCommitSha !== org?.engineering?.result?.commit;
  const partners = [...new Set([room.taskState.team?.astraRoleId, room.taskState.team?.neonRoleId, room.conversationRoleId])]
    .map(id => roles.find(role => role.id === id)).filter(role => role !== undefined);
  const mainline = room.taskState.mainline;
  const active = org && org.phase !== "done" && mainline?.authorization?.status === "active" &&
    mainline.authorization.taskSourceEventId === room.taskState.taskSourceEventId;
  const check = mainline?.pendingConditional;
  const checking = check?.status === "pending";
  const current = preview ?? (active && mainline?.proposal?.eventId === org.conversationPlanEventId ? mainline?.proposal : undefined);
  const chosen = active ? current?.options?.find(item => item.id === org.selectedOptionId) : undefined;
  const summary = room.mainlineView;
  const headline = preview?.title || chosen?.label || summary?.goal || current?.title || mainline?.goal?.title || (checking ? check.premises[0] : undefined);
  const openIssues = mainline?.reviews.filter(item => item.status === "open" && item.proposalEventId === current?.eventId);
  const currentReviews = mainline?.reviews.filter(item => item.proposalEventId === current?.eventId);
  const openReviewCount = summary?.openReviewCount ?? openIssues?.length ?? 0;
  const sourceEventId = current?.eventId ?? mainline?.proposal?.eventId ?? mainline?.goal?.sourceEventId;
  const running = active && !org.decision && !room.taskState.processCheck && ["discussing","coding","auditing"].includes(room.status);
  const note = running ? (summary?.constraints.at(-1) ?? org.operatorConstraints?.at(-1)) : preview?.unresolved?.[0];
  const stageLabel = summary?.stage ? mainlineStages[summary.stage] ?? summary.stage : phases[org?.engineering?.stage ?? "understand"];
  const acceptance = summary?.acceptance;
  const checklistEntries = org?.engineering?.acceptance;
  const taskDone = summary?.stage === "done" || org?.phase === "done";
  const acceptanceStats = acceptance?.structured && acceptance.rows.length ? acceptanceProgress(acceptance, taskDone) : undefined;
  const progressText = acceptanceStats?.text ?? stageLabel;
  const firstGap = acceptanceStats?.gap;
  const processCheck = room.taskState.processCheck || room.status === "needs_check";
  const pausedRoom = room.status === "paused" || room.status === "interrupted_on_restart";
  const needsUser = !!summary?.needsDecision || !!preview || !!processCheck || pausedRoom && !!firstGap;
  const decisionReason = processCheck ? "进程复检"
    : preview ? (preview.options && preview.options.length > 1 && !chosen ? "待选方案" : "待确认方案")
    : checking ? "待核对前提"
    : check?.status === "blocked" ? "条件未满足"
    : org?.decision || room.status === "awaiting_approval" ? "待决问题"
    : summary?.needsDecision ? "待决定"
    : pausedRoom && firstGap ? firstGap
    : pausedRoom ? "任务已暂停" : undefined;
  const goalText = headline || org?.request || org?.assignment?.goal || room.title;
  // 时间线使用原有的固定概览，切回任务清单后显示主线与验收项。
  const timelineOnly = props.timeline && !!org && !preview && !running;
  const details = <><Activity room={room} roles={roles} onRecords={props.onRecords}/>
    {error && <p className="mh-inspector-error" role="alert">{error} <button type="button" className="mh-progress-link" onClick={reload}>重试</button></p>}
    {loading ? <p className="mh-inspector-empty" role="status">正在核对当前方案…</p>
      : proposal ? <Plan room={room} onEndTask={props.onEndTask} proposal={proposal} plan={props.plan} busy={busy || !!room.hasActiveJob || !!room.queue?.length} key={proposal.eventId}
        roles={roles} onSend={props.onSend} onLocateEvent={onLocateEvent} />
      : !preview && org
        ? <Work {...props} /> : !headline && <header className="mh-conversation-overview">
          <div className="mh-progress-heading"><MessageCircle size={15} /><span>{room.hasActiveJob ? "正在对话" : "当前对话"}</span></div>
          <h2>{room.title}</h2>
        </header>}
  </>;
  return <div className="mh-progress">
    {!timelineOnly && (headline || acceptance || checklistEntries?.length) && <section className="mh-mainline" aria-label="需求主线">
      <header className="mh-progress-heading">
        <ListChecks size={15}/><span>{checking ? "正在核对前提" : check?.status === "blocked" ? "条件未满足"
          : preview ? "当前方案" : summary?.needsDecision ? "需要你决定" : running ? "Astra · " + stageLabel : "需求主线"}</span>
        {sourceEventId && <button className="mh-progress-link" type="button" onClick={()=>onLocateEvent(sourceEventId)}>查看原文<ArrowUpRight size={13}/></button>}
      </header>
      {(org || preview || acceptance || checklistEntries?.length) ? <dl className="mh-mainline-facts" aria-label="本轮概览">
        <div><dt>目标</dt><dd><h2 className="mh-work-goal">{firstMessageLine(goalText)}</h2></dd></div>
        <div><dt>进展</dt><dd>{progressText}{firstGap && <em>{firstGap}</em>}</dd></div>
        <div><dt>拍板</dt><dd data-decision={needsUser ? "needed" : undefined}>{needsUser ? "需要你拍板 · " + (decisionReason ?? "待决定") : "无需拍板"}</dd></div>
      </dl> : headline && <h2 className="mh-work-goal">{firstMessageLine(headline)}</h2>}
      {note && <small>{firstMessageLine(note)}</small>}
      {checking && <p>{check.premises.join("，")}</p>}
      {preview && !chosen && preview.options?.map(opt=><p key={opt.id}><b>{opt.id}</b>{firstMessageLine(opt.label)}</p>)}
      {current && currentReviews?.length ? <Review room={room} roles={roles} proposal={current} reviews={currentReviews}
        onSend={props.onSend} onLocateEvent={onLocateEvent} />
        : openReviewCount > 0 && sourceEventId ? <button type="button" className="mh-progress-link"
          onClick={()=>onLocateEvent(sourceEventId)}>复核意见 · {openReviewCount} 条待处理<ChevronRight size={14}/></button> : null}
      <AcceptanceChecklist view={acceptance} entries={checklistEntries} onLocateEvent={onLocateEvent} />
      {preview && <button type="button" className="mh-progress-link mh-settings-toggle" aria-expanded={showDetails}
        onClick={()=>setDetails(!showDetails)}><ChevronRight size={14}/>{showDetails ? "收起执行设置" : "方案详情与分支设置"}</button>}
    </section>}
    {preview ? showDetails && details : running && headline
      ? <details key={room.taskState.taskSourceEventId} className="mh-work-history">
          <summary>执行详情与任务分工</summary>{details}
        </details> : details}
    {pendingDelivery && <section className="mh-progress-section" aria-label="之前的交付">
      <div className="mh-progress-heading"><h3>上次验收通过，待合入</h3>
        <button type="button" className="mh-progress-link" onClick={props.onDiff}>查看变更<ChevronRight size={14} /></button>
      </div>
      <div className="mh-work-branch"><GitBranch size={14} /><span>{deliveryTarget?.defaultBranch ?? "原交付目标"}</span>
        <code title={finalCommitSha}>{finalCommitSha.slice(0, 9)}</code></div>
      {props.onDelivery && <button className="button secondary" type="button" disabled={busy || room.hasActiveJob}
        onClick={props.onDelivery}>预检上次交付</button>}
    </section>}
    {!headline && !proposal && !org && <RecentReply room={room} onRecords={props.onRecords} />}
    {partners.length > 0 && <details className="mh-progress-roles" open={!headline && !proposal && !org || undefined}>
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
    <ExternalSession roomId={room.id} archived={room.archivedAt != null} />
  </div>;
}
