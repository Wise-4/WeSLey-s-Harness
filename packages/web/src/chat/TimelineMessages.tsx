import type { TurnActivity, TurnTiming, WorkAudit } from "@myharness/shared";
import { BookOpen, Check, ChevronDown, CircleAlert, GitCommitHorizontal, ListChecks, PanelRight, RotateCcw, ShieldX, Square, Terminal } from "lucide-react";
import { lazy, memo, Suspense, useState, type ReactNode } from "react";
import { acceptanceStatusLabels, decisionTextLimit, hasExplicitRecipient, type CommandSpec, type DecisionCard, type DecisionInput,
  type MemoryUpdatedPayload, type MessageMedia, type OrganizationState, type RoleProfile } from "@myharness/shared";
import { ActivityRail, LiveElapsed } from "../shared/ActivityRail.js";
import { Answer, QuoteLink } from "./Answer.js";
import { RoleAvatar, roleTone } from "../shared/Avatar.js";
import { firstMessageLine, MessageMarkdown } from "./MessageMarkdown.js";
import { MemorySourceBadges, memorySources } from "../memory/MemorySourceBadges.js";
import { MemoryWriteNotice } from "../memory/MemoryWriteNotice.js";
import { StoredMessageMedia } from "./MessageMedia.js";
import type { OperatorProfile } from "../shared/preferences.js";
import { progressLabel, type ConfigOption, type LiveTurn, type MemoryHit, type RoomEvent } from "../shared/types.js";
import type { ChatDisplay, CollapseAllSignal, Decide, MessageFolds, OpenStage, ProcessPayload, TimelineSharedProps } from "./timeline-types.js";
import { AgentBody, CollapseToggle, ConfigBadges, CopyMarkdown, FailedReply, MentionText, MessageHeading,
  ResponseTiming, stopLabels, Timestamp, turnLabel, useMessageFold } from "./TimelineParts.js";

export { LiveMessage } from "./TimelineParts.js";
export { turnLabel };
export const Handoff = lazy(() => import("../stage/Handoff.js"));

export const ChatMessage = memo(function ChatMessage({ event, role, recipient, rolesByHandle, display, operator, focused, folds, collapseAllSignal, resultEvent }: {
  resultEvent?: RoomEvent;
  event: RoomEvent;
  role?: RoleProfile;
  recipient?: RoleProfile;
  rolesByHandle: ReadonlyMap<string, RoleProfile>;
  display: ChatDisplay;
  operator: OperatorProfile;
  focused: boolean;
  folds: MessageFolds;
  collapseAllSignal?: CollapseAllSignal;
}) {
  const human = event.kind === "human_message";
  const [collapsed, setCollapsed] = useMessageFold(folds, event.id, human ? undefined : collapseAllSignal);
  const payload = event.payload as (MessageMedia & { sourceEventIds?: number[]; summary?: string }) | undefined;
  const body = payload?.summary ?? event.contentText;
  const actual = (resultEvent?.payload as {summary?:string} | undefined)?.summary ?? body;
  const hasMedia = human && (!!payload?.attachments?.length || !!payload?.fileReferences?.length);
  const author = human ? undefined : role ?? { handle: event.actorId, displayName: "角色" };
  const folded = collapsed && !focused;
  return <article id={`event-${event.id}`} tabIndex={-1} data-memory-target={focused || undefined} data-kind={event.kind}
    data-role-tone={author ? roleTone(author) : undefined} data-operator={human || undefined} data-collapsed={folded || undefined}
    className={`mh-message mh-message--${human ? "human" : "agent"}`}>
    {author && <RoleAvatar role={author} />}
    <div className="mh-message-content">
      <MessageHeading role={role} human={human} humanName={operator.name} at={event.createdAt}>
        {recipient && !hasExplicitRecipient(body ?? "") && <span className="mh-handle" data-role-tone={roleTone(recipient)}>→ @{recipient.handle}</span>}
        <CopyMarkdown text={actual} />
        <CollapseToggle collapsed={folded} onToggle={() => setCollapsed((value) => !value)} />
      </MessageHeading>
      {folded ? <button type="button" className="mh-message-collapsed" onClick={() => setCollapsed(false)}>
        {firstMessageLine(actual, hasMedia ? "包含附件或文件引用" : "已收起消息")}
      </button> : <>
        {human && payload?.sourceEventIds?.map(id => <QuoteLink key={id} id={id} />)}
        {human ? (body && <div className="mh-human-text">
          {body.includes("\n") || /(?:\*\*|`|\]\()/u.test(body) ? <MessageMarkdown text={body} roles={rolesByHandle} /> : <MentionText text={body} roles={rolesByHandle} />}
        </div>)
          : body && <Answer event={event} text={body} author={role} resultEvent={resultEvent} roles={rolesByHandle} focused={focused} expanded={display !== "briefing"} />}
        {hasMedia && <StoredMessageMedia roomId={event.roomId} attachments={payload?.attachments ?? []} references={payload?.fileReferences ?? []} />}
      </>}
    </div>
  </article>;
});

function CommandEvidence({ event, focused }: { event: RoomEvent; focused: boolean }) {
  const evidence = event.payload as {
    code?: number | null; command?: CommandSpec; output?: string; signal?: string; timedOut?: boolean; truncated?: boolean;
    tree?: string; acceptanceRevision?: number;
  } | undefined;
  const argv = evidence?.command && [evidence.command.command, ...evidence.command.args];
  const result = evidence?.timedOut ? "超时" : typeof evidence?.code === "number" ? `退出码 ${evidence.code}` : evidence?.signal;
  return <EvidenceCard event={event} focused={focused} Icon={Terminal} title="测试结果" result={result}
    tone={evidence?.code === 0 ? "good" : result ? "warn" : undefined}>
    {evidence?.tree && <code className="mh-commit-sha" title={evidence.tree}>验证树 {evidence.tree.slice(0, 9)}
      {evidence.acceptanceRevision !== undefined && " · 验收版本 " + evidence.acceptanceRevision}</code>}
    {argv && <code className="mh-command" title={JSON.stringify(argv)}>{argv.map((arg) => /\s|^$/.test(arg) ? JSON.stringify(arg) : arg).join(" ")}</code>}
    {evidence?.output && <details className="mh-stream-detail mh-command-output" open={focused || undefined}>
      <summary><ChevronDown size={13} aria-hidden="true" /> 命令输出{evidence.truncated ? "（已截断）" : ""}</summary>
      <pre>{evidence.output}</pre>
    </details>}
  </EvidenceCard>;
}

function EvidenceCard({ event, focused, Icon, title, author, result, tone, folded, controls, children, receipt }: {
  receipt?: boolean;
  event: RoomEvent;
  focused: boolean;
  Icon: typeof Terminal;
  author?: RoleProfile;
  title: string;
  result?: string;
  tone?: "good" | "warn";
  folded?: boolean;
  controls?: ReactNode;
  children?: ReactNode;
}) {
  return <article id={`${receipt ? "receipt" : "event"}-${event.id}`} tabIndex={-1} data-memory-target={focused || undefined}
    data-collapsed={folded || undefined} className={`mh-evidence${tone ? ` mh-evidence--${tone}` : ""}`}>
    <div className="mh-evidence-header">
      {author ? <RoleAvatar role={author} size="sm" /> : <Icon size={15} aria-hidden="true" />}
      <strong>{title}</strong>
      {result && <span className="mh-evidence-result">{result}</span>}
      <Timestamp at={event.createdAt} />
      {controls}
    </div>
    {children}
  </article>;
}

function BriefingCard({ event, focused, omitSummary, roles, folds, collapseAllSignal, resultEvent, display }: {
  resultEvent?: RoomEvent; display: ChatDisplay;
  event: RoomEvent;
  focused: boolean;
  omitSummary?: boolean;
  roles: ReadonlyMap<string, RoleProfile>;
  folds: MessageFolds;
  collapseAllSignal?: CollapseAllSignal;
}) {
  const brief = event.payload as NonNullable<OrganizationState["briefing"]>;
  const authorId = (event.payload as { authorRoleId?: string }).authorRoleId;
  const author = authorId ? [...roles.values()].find(role => role.id === authorId) : undefined;
  const technical = resultEvent?.payload as import("@myharness/shared").EngineeringResult | undefined;
  const primary = technical ? roles.get("astra") : author;
  const title = omitSummary ? "交付验证与改动" : primary?.displayName ?? (technical ? "Astra" : "任务简报");
  const preview = omitSummary ? `${brief.files.length} 个改动文件` : technical?.summary ?? brief.summary;
  const [collapsed, setCollapsed] = useMessageFold(folds, event.id, collapseAllSignal);
  const folded = collapsed && !focused;
  return <EvidenceCard receipt event={event} focused={focused} Icon={ListChecks} title={title} tone="good" folded={folded}
    author={primary} result={technical && { change: "已验收", diagnosis: "诊断结论", poc: "实验结论" }[technical.kind]}
    controls={<>
      {brief.summary && <CopyMarkdown text={technical?.summary ?? brief.summary} />}
      <CollapseToggle collapsed={folded} onToggle={() => setCollapsed((value) => !value)} />
    </>}>
    {folded
      ? <button type="button" className="mh-message-collapsed" onClick={() => setCollapsed(false)}>
        {firstMessageLine(preview, `${title}（点击展开）`)}
      </button>
      : <>
        {!omitSummary && <Answer report event={event} text={brief.summary} roles={roles} author={author} resultEvent={resultEvent}
          focused={focused} expanded={display !== "briefing"} />}
        {omitSummary && (brief.verification || brief.files.length > 0) && <details className="mh-stream-detail mh-command-output" open={omitSummary || undefined}>
          <summary><ChevronDown size={13} aria-hidden="true" />{brief.verification ? "验证结果 · " : ""}{brief.files.length} 个改动文件</summary>
          {brief.verification && <pre>{brief.verification}</pre>}
          {!!brief.files.length && <ul>{brief.files.map((file) => <li key={file}><code>{file}</code></li>)}</ul>}
        </details>}
      </>}
  </EvidenceCard>;
}

export function DecisionNotice({ card, event, focused, active, answer, disabled, onDecide }: {
  card: DecisionCard; event?: RoomEvent; focused?: boolean; active: boolean; answer?: DecisionInput; disabled: boolean; onDecide: Decide;
}) {
  const [text, setText] = useState("");
  const hasText = !!text.trim();
  const editable = active && !answer;
  return <article id={event && `event-${event.id}`} tabIndex={-1} data-memory-target={focused || undefined}
    className="mh-decision" data-active={active || undefined}>
    <header className="mh-evidence-header">
      {answer ? <Check size={15} aria-hidden="true" /> : <ListChecks size={15} aria-hidden="true" />}
      <strong>{answer ? "已拍板" : active ? "待我拍板" : "拍板记录"}</strong>
      {event && <Timestamp at={event.createdAt} />}
    </header>
    <p>{card.question}</p>
    <form className="mh-decision-form" onSubmit={(event) => {
      event.preventDefault();
      if (editable && !disabled && hasText) void onDecide({ cardId: card.id, text });
    }}>
      {editable && <label>
        补充说明（可选）
        <textarea value={text} rows={2} maxLength={decisionTextLimit} disabled={disabled}
          onChange={(event) => setText(event.target.value)} />
      </label>}
      <div className="mh-decision-options" role="group" aria-label="拍板选项">
        {card.options.map(({ id, label }) => <button key={id} type="button" className="button secondary"
          aria-pressed={answer?.optionId === id} disabled={!editable || disabled}
          onClick={() => { void onDecide({ cardId: card.id, optionId: id, ...(hasText && { text }) }); }}>
          {answer?.optionId === id && <Check size={14} aria-hidden="true" />}{label}
        </button>)}
        {editable && <button type="submit" className="button secondary" disabled={disabled || !hasText}>
          {card.kind === "revision_limit" ? "提交自定义答复并继续复审" : "提交自定义答复"}
        </button>}
      </div>
    </form>
    {answer?.text && <div>
      <strong>{answer.optionId ? "补充说明" : "自定义答复"}</strong>
      <p>{answer.text}</p>
    </div>}
  </article>;
}

export function ProcessCapsule({ label, nodeId, onOpenStage, expanded, onToggle }: {
  label: string; nodeId?: string; onOpenStage?: OpenStage;
  expanded: boolean; onToggle(): void;
}) {
  const content = <><i aria-hidden="true" /><span title={label}>{label}</span></>;
  return <div className="mh-process">
    {onOpenStage
      ? <button type="button" className="mh-process-link" onClick={() => onOpenStage(nodeId)}>
        {content}<PanelRight size={13} aria-hidden="true" /><span className="mh-process-action">查看进展</span>
      </button>
      : <button type="button" className="mh-process-link" aria-expanded={expanded} onClick={onToggle}>
        {content}<ChevronDown size={13} aria-hidden="true" /><span className="mh-process-action">查看记录</span>
      </button>}
  </div>;
}

export function BackgroundTurns({ turns, roles, organization, onShowPlan, onOpenStage, onStopTurn, stoppingTurnIds }: {
  turns: LiveTurn[]; roles: Map<string, RoleProfile>; organization?: OrganizationState;
} & TimelineSharedProps) {
  const [expanded, setExpanded] = useState(false);
  const nodes = new Map(organization?.nodes.map(node => [node.id, node]));
  const queued = organization?.nodes.filter(node => node.workerStage === "queued").length ?? 0;
  const first = turns[0]!;
  const solo = turns.length === 1;
  const label = solo ? "@" + (roles.get(first.roleId)?.handle ?? first.roleId) + " · " + turnLabel(first)
    : turns.length + " 项并行处理";
  function stopButton(turn: LiveTurn) {
    const name = roles.get(turn.roleId)?.handle ?? turn.roleId;
    return <button type="button" className="mh-turn-stop" disabled={stoppingTurnIds?.has(turn.turnId)}
      onClick={() => onStopTurn(turn.turnId)} aria-label={`停止 @${name}`} title="仅停止此回合">
      <Square size={11} />停止</button>;
  }
  return <section className="mh-parallel" aria-label="后台执行">
    <div className="mh-process" data-live>
      <button type="button" className="mh-process-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <i aria-hidden="true" /><span>{label}{queued > 0 && " · " + queued + " 项等待"}</span><ChevronDown size={14}/>
      </button>
      {onShowPlan && <button className="mh-open-work" type="button" onClick={onShowPlan}>看分工<PanelRight size={13} /></button>}
      {solo && stopButton(first)}
    </div>
    {expanded && <ul>{turns.map(turn => {
      const node = turn.nodeId && nodes.get(turn.nodeId);
      return <li key={turn.turnId} data-turn-id={turn.turnId}>
        <button type="button" onClick={() => node && onOpenStage ? onOpenStage(node.id) : onShowPlan?.()}>
          <strong>@{roles.get(turn.roleId)?.handle ?? turn.roleId}</strong>
          <span>{node && node.goal || turnLabel(turn)}</span>
          <LiveElapsed startedAt={turn.startedAt} />
        </button>
        {!solo && stopButton(turn)}
      </li>;
    })}</ul>}
  </section>;
}

export const TimelineEvent = memo(function TimelineEvent({ event, isReply, roles, rolesByHandle, display, operator, currentBranch, focused, onOpenSource, undoneMemory, decision, omitBriefingSummary, folds, collapseAllSignal, resultEvent }: {
  isReply?: boolean;
  resultEvent?: RoomEvent;
  event: RoomEvent;
  roles: Map<string, RoleProfile>;
  rolesByHandle: ReadonlyMap<string, RoleProfile>;
  display: ChatDisplay;
  operator: OperatorProfile;
  currentBranch?: string;
  focused: boolean;
  onOpenSource: (hit: MemoryHit) => void;
  undoneMemory: boolean;
  decision?: Pick<Parameters<typeof DecisionNotice>[0], "active" | "answer" | "disabled" | "onDecide">;
  omitBriefingSummary?: boolean;
  folds: MessageFolds;
  collapseAllSignal?: CollapseAllSignal;
}) {
  const role = roles.get(event.actorId);
  switch (event.kind) {
    case "memory.confirmed": {
      const suggestion = event.payload as { roomId?: string; sourceEventId?: number; target: string };
      const id = suggestion.sourceEventId;
      return <EvidenceCard event={event} focused={focused} Icon={BookOpen}
        title={suggestion.target === "facts" ? "你确认的项目事实" : "你确认的个人偏好"}>
        <p>{event.contentText}</p>
        {id && <MemorySourceBadges hits={[{ id, roomId: suggestion.roomId, sourceEventId: id, workspaceId: event.workspaceId,
          title: "建议所依据的原话", snippet: "", createdAt: event.createdAt }]} onOpen={onOpenSource}/>}
      </EvidenceCard>;
    }
    case "memory.updated":
      return <MemoryWriteNotice event={event} actor={event.actorType === "human" ? operator.name : role?.handle} payload={event.payload as MemoryUpdatedPayload}
        undone={undoneMemory} focused={focused} />;
    case "agent_message": {
      const info = event.payload as (ProcessPayload & { activity?: TurnActivity; durationMs?: number; timing?: TurnTiming;
        configOptions?: ConfigOption[]; toolRecovery?: unknown }) | undefined;
      const reason = info?.stopReason;
      return <EvidenceCard receipt={isReply} event={event} title={role?.displayName ?? "执行记录"} Icon={BookOpen} author={role} focused={focused}>
        <ConfigBadges options={info?.configOptions} />
        {info?.handoff && <Suspense fallback={null}><Handoff reply={event} receipt={info.handoff} /></Suspense>}
        {isReply ? <ActivityRail activity={info?.activity} durationMs={info?.durationMs} expanded={display === "full"} /> :
          <AgentBody text={event.contentText} activity={info?.activity} display={display} roles={rolesByHandle} durationMs={info?.durationMs} />}
        {info?.emptyFailure && <FailedReply failure={info.emptyFailure} recovered={!!info.toolRecovery} />}
        <MemorySourceBadges hits={memorySources(event)} onOpen={onOpenSource} />
        {info?.timing && <ResponseTiming timing={info.timing} />}
        {!info?.emptyFailure && reason && reason !== "end_turn" && <span className="mh-message-note mh-incomplete">
          <CircleAlert size={13} aria-hidden="true" /> {stopLabels[reason] ?? "回复未完成"}</span>}
      </EvidenceCard>;
    }
    case "test_result":
      return <CommandEvidence event={event} focused={focused} />;
    case "commit_created": {
      const branch = (event.payload as { branch?: string } | undefined)?.branch ?? currentBranch;
      return <EvidenceCard event={event} focused={focused} Icon={GitCommitHorizontal} title="已提交到本地" tone="good">
        {branch && <p><code>{branch}</code></p>}
        {event.contentText && <code className="mh-commit-sha">{event.contentText}</code>}
      </EvidenceCard>;
    }
    case "acp_setup_retry":
      return <EvidenceCard event={event} focused={focused} Icon={RotateCcw} title="正在重新连接模型">
        <p>{event.contentText}</p>
      </EvidenceCard>;
    case "work_proposed": {
      const owner = role ?? roles.get((event.payload as { roleId?: string }).roleId ?? "");
      return <details id={`event-${event.id}`} className="mh-recorded-plan" key={String(focused)}
        tabIndex={-1} data-memory-target={focused || undefined} open={focused || undefined}>
        <summary><ListChecks size={15} />{owner?.displayName ?? "团队"} 的方案 · #{event.seq}
          <ChevronDown size={14} /><Timestamp at={event.createdAt} /></summary>
        <MessageMarkdown text={event.contentText ?? ""} roles={rolesByHandle} />
      </details>;
    }
    case "agent_assigned":
    case "work_inputs_bound":
    case "agent_artifact":
    case "work_progress": {
      const data = event.payload as { nodeId?: string; stage?: string; planItemKey?: string; commit?: string; tree?: string;
        rationale?: string; writeScope?: string[]; base?: string };
      const title = event.kind === "agent_assigned" ? "分派任务" : event.kind === "work_inputs_bound" ? "执行基线"
        : event.kind === "agent_artifact" ? "子任务产出" : progressLabel(data.stage);
      return <EvidenceCard event={event} focused={focused} Icon={BookOpen} title={title} result={data.planItemKey}>
        {event.contentText && <MessageMarkdown text={event.contentText} roles={rolesByHandle} />}
        {data.rationale && data.rationale !== event.contentText && <p>{data.rationale}</p>}
        {data.writeScope?.length && <p>改动范围 · {data.writeScope.join("、")}</p>}
        {data.base && <code className="mh-commit-sha">基线 {data.base}</code>}
        {data.commit && <code className="mh-commit-sha">提交 {data.commit}</code>}
        {data.tree && <code className="mh-commit-sha">树 {data.tree}</code>}
      </EvidenceCard>;
    }
    case "work_audit": {
      const audit = event.payload as WorkAudit;
      if (audit.stage === "proposal_review") {
        const author = roles.get(audit.roleId);
        return <EvidenceCard event={event} focused={focused} Icon={ListChecks} author={author}
          title={`${author ? "@" + author.handle + " · " : ""}方案复核`}
          result={{ agree: "同意", disagree: "有分歧", uncertain: "待核实" }[audit.verdict]}>
          {audit.differences?.map((difference, i) => <p key={i}>{difference}</p>)}
          {audit.impact && <MessageMarkdown text={audit.impact} roles={rolesByHandle} />}
        </EvidenceCard>;
      }
      if (audit.stage === "condition_check") return <EvidenceCard event={event} focused={focused}
        Icon={ListChecks} title="条件核对" result={audit.satisfied ? "前提满足" : "前提未满足"}>
        <MessageMarkdown text={audit.detail} roles={rolesByHandle} />
      </EvidenceCard>;
      if (audit.stage === "review_resolution") {
        const author = roles.get(audit.roleId);
        return <EvidenceCard event={event} focused={focused} Icon={ListChecks} author={author} title="定向复核"
          result={{ adopt: "采纳", reject: "驳回", insufficient: "证据不足" }[audit.verdict]}>
          {event.contentText && <MessageMarkdown text={event.contentText} roles={rolesByHandle} />}
          {audit.impact && <MessageMarkdown text={audit.impact} roles={rolesByHandle} />}
        </EvidenceCard>;
      }
      return <EvidenceCard event={event} focused={focused} Icon={ListChecks} title="独立审查"
        result={audit.verdict === "pass" ? "通过" : "需修订"} tone={audit.verdict === "pass" ? "good" : "warn"}>
        <code className="mh-commit-sha" title={audit.snapshot.worktreeTree}>审查树 {audit.snapshot.worktreeTree.slice(0, 9)} · 验收版本 {audit.acceptanceRevision}</code>
        <MessageMarkdown text={audit.summary} roles={rolesByHandle} />
        {audit.findings.map((finding, index) => <p key={index}>{finding}</p>)}
        {Object.values(audit.coverage).map((item, index) => <p key={index}>{item.status === "unverified" && "未验证 · "}{item.detail}</p>)}
        {audit.items?.map(item => <p key={item.index}>{acceptanceStatusLabels[item.status]} · {item.item} · {item.observation}</p>)}
      </EvidenceCard>;
    }
    case "technical_result": {
      const result = event.payload as import("@myharness/shared").EngineeringResult;
      const title = { change: "改动已验收", diagnosis: "诊断结论", poc: "实验结论" }[result.kind];
      return <EvidenceCard receipt={isReply} event={event} focused={focused} Icon={ListChecks} title={title} tone="good"
        controls={<CopyMarkdown text={result.summary} />}>
        {!isReply && <MessageMarkdown text={result.summary} roles={rolesByHandle} />}
        <Answer report event={event} text={result.summary} roles={rolesByHandle} author={role} focused={focused} expanded={display !== "briefing"} />
      </EvidenceCard>;
    }
    case "decision_requested":
      return <DecisionNotice card={event.payload as DecisionCard} event={event} focused={focused} {...decision!} />;
    case "briefing":
      return <BriefingCard event={event} resultEvent={resultEvent} display={display} focused={focused} omitSummary={omitBriefingSummary} roles={rolesByHandle}
        folds={folds} collapseAllSignal={collapseAllSignal} />;
    case "tool_denied":
      return <EvidenceCard event={event} focused={focused} Icon={ShieldX} title="工具请求已拒绝" tone="warn"
        result={role ? `@${role.handle}` : undefined}>
        {event.contentText && <p>{event.contentText}</p>}
      </EvidenceCard>;
    case "attachment_notice":
      return <EvidenceCard event={event} focused={focused} Icon={CircleAlert} title="图片未发送给角色" tone="warn">
        {event.contentText && <p>{event.contentText}</p>}
      </EvidenceCard>;
    case "worktree_missing":
      return <EvidenceCard event={event} focused={focused} Icon={CircleAlert} title="任务工作树已缺失，已使用主仓库" tone="warn">
        {event.contentText && <p>{event.contentText}</p>}
      </EvidenceCard>;
    case "agent_silent":
      return <EvidenceCard event={event} focused={focused} Icon={CircleAlert} title="角色仍在运行" tone="warn"
        result={role ? `@${role.handle}` : undefined}>
        {event.contentText && <p>{event.contentText}</p>}
      </EvidenceCard>;
    case "restart_detected":
      return <EvidenceCard event={event} focused={focused} Icon={RotateCcw} title="守护进程重启，等待继续" tone="warn" />;
    case "previous_processes_detached":
      return <EvidenceCard event={event} focused={focused} Icon={Check} title="操作者已核对并解除旧进程关联">
        <p>{event.contentText}</p>
      </EvidenceCard>;
    case "stopped":
    case "paused":
    case "quota_exhausted":
      return <EvidenceCard event={event} focused={focused} Icon={CircleAlert}
        title={event.kind === "paused" ? (event.payload as { sideDiscussion?: boolean } | undefined)?.sideDiscussion ? "这次直聊已中断" : "任务已暂停" : event.kind === "stopped" ? "执行已中断" : "模型额度受限"} tone="warn">
        {event.contentText && <p>{event.contentText}</p>}
      </EvidenceCard>;
    default:
      return focused && <EvidenceCard event={event} focused={focused} Icon={BookOpen} title="原始记录">
        {event.contentText && <MessageMarkdown text={event.contentText} />}
      </EvidenceCard>;
  }
});
