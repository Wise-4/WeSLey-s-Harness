import type { AgentToolActivity, TurnActivity, TurnTiming, WorkAudit } from "@myharness/shared";
import { BookOpen, Check, ChevronDown, ChevronUp, CircleAlert, Copy, GitCommitHorizontal, ListChecks, PanelRight, RotateCcw,
  ShieldX, Square, Terminal } from "lucide-react";
import { lazy, memo, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { decisionTextLimit, findRoleMentions, hasExplicitRecipient, type CommandSpec, type DecisionCard, type DecisionInput,
  type EmptyFailure, type MemoryUpdatedPayload, type MessageMedia, type OrganizationState,
  type RoleProfile } from "@myharness/shared";
import { ActivityRail, LiveElapsed, ThoughtStep, ToolSteps } from "./ActivityRail.js";
import { RoleAvatar, roleTone } from "./Avatar.js";
import { firstMessageLine, MessageMarkdown } from "./MessageMarkdown.js";
import { Answer, QuoteLink } from "./Answer.js";
import { MemorySourceBadges, memorySources } from "./MemorySourceBadges.js";
import { MemoryWriteNotice } from "./MemoryWriteNotice.js";
import { StoredMessageMedia } from "./MessageMedia.js";
import type { OperatorProfile } from "./preferences.js";
import { progressLabel, type ConfigOption, type LiveTurn, type MemoryHit, type RoomEvent } from "./types.js";
import type { CollapseAllSignal, ChatDisplay, ChatTimelineProps, ProcessPayload } from "./ChatTimeline.js";

export const Handoff = lazy(() => import("./Handoff.js"));
const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
function Timestamp({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()} title={date.toLocaleString("zh-CN")}>{timeFormat.format(date)}</time>;
}

function ConfigBadges({ options }: { options?: ConfigOption[] }) {
  const model = options?.find(({ key }) => key === "model")?.currentValue;
  const effort = options?.find(({ key }) => key === "effort")?.currentValue;
  const speed = options?.find(({ key }) => key === "speed")?.currentValue;
  return <>{typeof model === "string" && <span className="mh-model-tag" title={model}>{model}</span>}
    {typeof effort === "string" && <span className="mh-model-tag mh-effort-tag" title="本轮思考深度">{effort}</span>}
    {(speed === true || speed === "fast") && <span className="mh-model-tag" title="本轮速度">快速</span>}</>;
}

function CollapseToggle({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  return <button type="button" className="mh-collapse-toggle" aria-expanded={!collapsed}
    aria-label={collapsed ? "展开消息" : "收起消息"} title={collapsed ? "展开消息" : "收起消息"} onClick={onToggle}>
    {collapsed ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronUp size={13} aria-hidden="true" />}
    <span>{collapsed ? "展开" : "收起"}</span>
  </button>;
}

export type MessageFolds = Map<number, CollapseAllSignal>;

function useMessageFold(folds: MessageFolds, id: number, signal?: CollapseAllSignal) {
  const [local, setLocal] = useState(() => folds.get(id));
  const version = signal?.version ?? 0;
  const collapsed = local?.version === version ? local.collapsed : signal?.collapsed ?? false;
  function setCollapsed(value: boolean | ((current: boolean) => boolean)) {
    const fold = { version, collapsed: typeof value === "function" ? value(collapsed) : value };
    folds.set(id, fold);
    setLocal(fold);
  }
  return [collapsed, setCollapsed] as const;
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* Fall back to the selection based copy path. */ }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  } catch {
    return false;
  }
}

function CopyMarkdown({ text }: { text?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return <button type="button" className="mh-copy-toggle" aria-label="复制 Markdown" title="复制 Markdown"
    data-copied={copied || undefined} disabled={!text?.trim()} onClick={() => {
      if (!text) return;
      void writeClipboard(text).then((copied) => {
        if (!copied) return;
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1600);
      });
    }}>
    {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
    <span>{copied ? "已复制" : "复制"}</span>
  </button>;
}

const preparing = { connecting: "正在连接宿主", opening: "正在建立会话", restoring: "正在恢复会话", waiting: "等待模型输出" };

export function turnLabel(turn: LiveTurn) {
  if (turn.queuePosition) return "排队中 · 第 " + turn.queuePosition + " 位";
  if (turn.phase) return preparing[turn.phase];
  if (turn.toolCount && turn.blocks?.at(-1)?.type === "tool") return `处理中 · 已调用 ${turn.toolCount} 次工具`;
  return turn.text ? "正在回复" : "模型处理中";
}

function ResponseTiming({ timing }: { timing: TurnTiming }) {
  const { acquiredMs, initializedMs, configuredMs, submittedMs, firstActivityMs, firstTextMs } = timing;
  const seconds = (ms: number) => ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " 秒";
  return <details className="mh-response-timing">
    <summary>{firstTextMs !== undefined ? "首段文字 " + seconds(firstTextMs) : "回合用时明细"}</summary>
    <div>取得执行槽 {seconds(acquiredMs)} · {timing.hot ? "复用进程" : "启动宿主"} {seconds(initializedMs - acquiredMs)}
      {" · "}{timing.resumed ? "恢复会话" : "建立会话"} {seconds(configuredMs - initializedMs)}
      {" · 准备材料 "}{seconds(submittedMs - configuredMs)}</div>
    {timing.queueMs !== undefined && <div>宿主明确报告的排队时长 {seconds(timing.queueMs)}</div>}
    {timing.firstToolMs !== undefined && <div>提交至首次工具活动 {seconds(timing.firstToolMs - submittedMs)}</div>}
    <div>提交后{firstActivityMs === undefined ? "未收到活动" : "首次活动 " + seconds(firstActivityMs - submittedMs)}
      {" · "}{firstTextMs === undefined ? "无正文" : "首段文字 " + seconds(firstTextMs - submittedMs)}</div>
  </details>;
}

function MessageHeading({ role, at, human, humanName, options, live, children }: {
  role?: RoleProfile;
  at: number;
  human?: boolean;
  humanName?: string;
  options?: ConfigOption[];
  live?: LiveTurn;
  children?: ReactNode;
}) {
  return <div className="mh-message-heading">
    <strong>{human ? humanName || "你" : role?.displayName ?? "角色"}</strong>
    {role && <span className="mh-handle">@{role.handle}</span>}
    <ConfigBadges options={options} />
    {live && <span className="mh-live-tag"><i aria-hidden="true" />正在回复</span>}
    <Timestamp at={at} />
    {children}
  </div>;
}

function AgentBody({ text, activity, display, roles, live, startedAt, durationMs }: {
  text?: string; activity?: TurnActivity; display: ChatDisplay; roles: ReadonlyMap<string, RoleProfile>;
  live?: boolean; startedAt?: number; durationMs?: number;
}) {
  if (display === "briefing") return text && <MessageMarkdown text={text} roles={roles} live={live} />;
  const blocks = activity?.blocks;
  const expanded = display === "full";
  const rail = <ActivityRail activity={activity} live={live} startedAt={startedAt} durationMs={durationMs}
    summaryOnly={!!blocks?.length} expanded={expanded} />;
  if (!blocks?.length) return <>{text && <MessageMarkdown text={text} roles={roles} live={live} />}{rail}</>;
  const hasActivity = blocks.some(({ type }) => type !== "text");
  const toolsById = new Map(activity?.toolActivity?.map((tool) => [tool.id, tool]));
  const steps: ReactNode[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (block.type === "tool") {
      const start = i;
      const tools: AgentToolActivity[] = [];
      for (let next = blocks[i]; next?.type === "tool"; next = blocks[++i]) {
        const tool = toolsById.get(next.toolId);
        if (tool) tools.push(tool);
      }
      i--;
      if (tools.length) steps.push(<ToolSteps key={start} tools={tools} expanded={expanded} live={live} />);
    } else if (block.type === "thought") {
      steps.push(<ThoughtStep key={i} text={block.text} expanded={expanded} />);
    } else if (block.text) {
      steps.push(<MessageMarkdown key={i} text={block.text} roles={roles} live={live} />);
    }
  }
  return <>{hasActivity || live ? <>{rail}{steps}</> : <>{steps}{rail}</>}</>;
}

export const LiveMessage = memo(function LiveMessage({ turn, role, rolesByHandle, stopping, onStop, collapseAllSignal }: {
  turn: LiveTurn; role?: RoleProfile; rolesByHandle: ReadonlyMap<string, RoleProfile>; stopping: boolean; onStop: (turnId: string) => void;
  collapseAllSignal?: CollapseAllSignal;
}) {
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    if (collapseAllSignal) setCollapsed(collapseAllSignal.collapsed);
  }, [collapseAllSignal?.version]);
  const author = role ?? { handle: turn.roleId, displayName: "角色" };
  return <article className="mh-message mh-message--agent" data-role-tone={roleTone(author)} data-turn-id={turn.turnId} data-collapsed={collapsed || undefined}>
    <RoleAvatar role={author} active />
    <div className="mh-message-content">
      <MessageHeading role={role} at={turn.startedAt} live={turn}>
        <CopyMarkdown text={turn.text} />
        <CollapseToggle collapsed={collapsed} onToggle={() => setCollapsed((value) => !value)} />
        <button className="mh-turn-stop" type="button" aria-label={role ? `停止 @${role.handle}` : "停止回合"}
          title="仅停止此回合" disabled={stopping} onClick={() => onStop(turn.turnId)}>
          <Square size={11} aria-hidden="true" /> {stopping ? "停止中" : "停止"}
        </button>
      </MessageHeading>
      {!turn.phase && (collapsed
        ? <button type="button" className="mh-message-collapsed" onClick={() => setCollapsed(false)}>
          {firstMessageLine(turn.text, "正在回复（点击展开）")}
        </button>
        : turn.text && <MessageMarkdown text={turn.text} roles={rolesByHandle} live />)}
    </div>
  </article>;
});

function MentionText({ text, roles }: { text: string; roles: ReadonlyMap<string, RoleProfile> }) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const mention of findRoleMentions(text)) {
    const role = roles.get(mention.handle);
    if (!role) continue;
    parts.push(text.slice(cursor, mention.start));
    parts.push(<span key={mention.start} className="mh-inline-mention" data-role-tone={roleTone(role)}>{text.slice(mention.start, mention.end)}</span>);
    cursor = mention.end;
  }
  return <>{parts}{text.slice(cursor)}</>;
}

const stopLabels: Record<string, string> = {
  adapter_cancelled: "适配器已中断回复", cancelled: "回复已中断", max_tokens: "达到输出上限", max_turn_requests: "达到请求上限", refusal: "角色拒绝回复",
};

function FailedReply({ failure, recovered }: { failure: EmptyFailure; recovered: boolean }) {
  return <div className="mh-failed-reply">
    <strong><CircleAlert size={14} aria-hidden="true" />{failure.reason === "tool_denied" ? "工具被拒绝，角色未给出回复" : "工具运行失败，角色未给出回复"}</strong>
    {recovered && <p>已请角色用现有资料补答，仍未收到完整回复。</p>}
    {failure.deniedTools.length > 0 && <ul>
      {failure.deniedTools.map(({ label }, index) => <li key={`${label}:${index}`}>
        <code>{label}</code>
      </li>)}
    </ul>}
  </div>;
}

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

export type Decide = (input: DecisionInput) => Promise<void>;
export type OpenStage = (nodeId?: string) => void;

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
} & Pick<ChatTimelineProps, "onShowPlan" | "onOpenStage" | "onStopTurn" | "stoppingTurnIds">) {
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
      return <EvidenceCard event={event} focused={focused} Icon={ListChecks} title="独立审查"
        result={audit.verdict === "pass" ? "通过" : "需修订"} tone={audit.verdict === "pass" ? "good" : "warn"}>
        <code className="mh-commit-sha" title={audit.snapshot.worktreeTree}>审查树 {audit.snapshot.worktreeTree.slice(0, 9)} · 验收版本 {audit.acceptanceRevision}</code>
        <MessageMarkdown text={audit.summary} roles={rolesByHandle} />
        {audit.findings.map((finding, index) => <p key={index}>{finding}</p>)}
        {Object.values(audit.coverage).map((item, index) => <p key={index}>{item.status === "unverified" && "未验证 · "}{item.detail}</p>)}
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
