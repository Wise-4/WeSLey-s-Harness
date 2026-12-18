import type { AgentToolActivity, HandoffReceipt, HandoffSelection, HandoffView, TurnActivity, TurnTiming } from "@myharness/shared";
import {
  AtSign, ArrowDown, ArrowRight, ArrowUp, BookOpen, Check, ChevronDown, ChevronUp, CircleAlert, Code2, Copy, FileCode2,
  GitCommitHorizontal, ListChecks, MessageSquare, PanelRight, RotateCcw, ShieldX, Square, Terminal, X,
} from "lucide-react";
import {
  lazy, memo, Suspense, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type FormEvent, type ReactNode, type Ref, type UIEvent,
} from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import {
  conversationApproval, delegationIntent, decisionTextLimit, dialogueText, explicitWorktree, findRoleMentions, hasExplicitRecipient, maskRoleMentionCode, normalizeRoleHandle, resolveMessageRoutePreview, roleHandlePattern,
  type CommandSpec, type DecisionCard, type DecisionInput, type EmptyFailure, type MemoryUndonePayload, type MemoryUpdatedPayload, type MessageMedia,
  type OrganizationState, type RoleProfile, type RoomFileReference,
} from "@myharness/shared";
import { ActivityRail, LiveElapsed, ThoughtStep, ToolSteps } from "./ActivityRail.js";
import { RoleAvatar, roleTone } from "./Avatar.js";
import { firstMessageLine, MessageMarkdown } from "./MessageMarkdown.js";
export { MessageMarkdown } from "./MessageMarkdown.js";
import { errorText } from "./api.js";

import { Answer, AnswerActions, HandoffActions, QuoteLink, matchBriefings, type AnswerControls } from "./Answer.js";
import { MemorySourceBadges, memorySources } from "./MemorySourceBadges.js";
import { MemoryWriteNotice } from "./MemoryWriteNotice.js";
import { AddImagesButton, DraftMedia, StoredMessageMedia, encodeDraftImages, fileSourceLabel, projectRefLabel, useComposerMedia, useFileSuggestions } from "./MessageMedia.js";
import { defaultOperatorProfile, type OperatorProfile } from "./preferences.js";
import { RoomNavigator } from "./RoomNavigator.js";
import { roomDraft, type DraftQuote } from "./room-drafts.js";
import type { ProposalView } from "./use-proposal.js";
import { progressLabel, type ConfigOption, type LiveTurn, type MemoryHit, type MemorySource, type MessageDraft, type RoomDetail, type RoomEvent } from "./types.js";
import { timelineEntryId, timelinePosition, useTimelineWindow, type TimelineEntry } from "./use-timeline-window.js";
import "./chat.css";

const Handoff = lazy(() => import("./Handoff.js"));
const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const visibleEvents = new Set<RoomEvent["kind"]>([
  "human_message", "agent_message", "test_result", "commit_created", "technical_result", "work_proposed", "work_audit", "acp_setup_retry", "decision_requested", "briefing",
  "restart_detected", "previous_processes_detached", "quota_exhausted", "paused", "stopped",
  "tool_denied", "attachment_notice", "worktree_missing", "memory.updated", "agent_silent",
]);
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

export interface CollapseAllSignal { collapsed: boolean; version: number }

type MessageFolds = Map<number, CollapseAllSignal>;
// 只记正在查阅的工作原件和行内偏移。对话位置仍由独立的虚拟列表管理。
const recordPositions = new Map<string, { id: number; offset: number }>();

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

function turnLabel(turn: LiveTurn) {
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

export type ChatDisplay = "briefing" | "timeline" | "full";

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

const LiveMessage = memo(function LiveMessage({ turn, role, rolesByHandle, stopping, onStop, collapseAllSignal }: {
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

const ChatMessage = memo(function ChatMessage({ event, role, recipient, rolesByHandle, display, operator, focused, folds, collapseAllSignal, resultEvent }: {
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

type Decide = (input: DecisionInput) => Promise<void>;
type OpenStage = (nodeId?: string) => void;

function DecisionNotice({ card, event, focused, active, answer, disabled, onDecide }: {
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

function ProcessCapsule({ label, nodeId, onOpenStage, expanded, onToggle }: {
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

function BackgroundTurns({ turns, roles, organization, onShowPlan, onOpenStage, onStopTurn, stoppingTurnIds }: {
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

const TimelineEvent = memo(function TimelineEvent({ event, isReply, roles, rolesByHandle, display, operator, currentBranch, focused, onOpenSource, undoneMemory, decision, omitBriefingSummary, folds, collapseAllSignal, resultEvent }: {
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
      const audit = event.payload as import("@myharness/shared").EngineeringAudit;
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

interface ChatTimelineProps {
  onCancelQueued?(id?: string): void;
  toolbar?: ReactNode;
  appearance?: ReactNode;
  workTop?: HTMLDivElement | null;
  workRecords?: HTMLDivElement | null;
  onRecords?(): void;
  onQuote?: AnswerControls["onQuote"];
  onSend?(draft: MessageDraft): Promise<void>;
  onTaskDiff?(): void;
  proposalId?: number;
  onShowPlan?(): void;
  room: RoomDetail;
  roles: RoleProfile[];
  display?: ChatDisplay;
  operator?: OperatorProfile;
  focusedSource?: RoomEvent;
  historyTarget?: { roomId: string; id: number };
  onOpenSource: (hit: MemorySource) => void;
  onStopTurn: (turnId: string) => void;
  stoppingTurnIds?: ReadonlySet<string>;
  busy: boolean;
  onLoadHistory?(until?: number | "after" | "latest", signal?: AbortSignal): Promise<boolean>;
  onDecide?: Decide;
  onOpenStage?: OpenStage;
  collapseAllSignal?: CollapseAllSignal;
}

export function ChatTimeline(props: ChatTimelineProps) {
  return <RoomTimeline key={props.room.id} {...props} />;
}

type ProcessPayload = {
  handoff?: HandoffReceipt;
  nodeId?: string; instanceId?: string; requestEventId?: number; cardId?: string; stopReason?: string; sideDiscussion?: boolean;
  emptyFailure?: EmptyFailure; code?: number; timedOut?: boolean; signal?: string;
};

function RoomTimeline({ room, roles, onCancelQueued, toolbar, appearance, workTop, workRecords, onRecords, proposalId, onShowPlan, onQuote, onSend, onTaskDiff, display = "briefing", operator = defaultOperatorProfile, focusedSource, historyTarget,
  onOpenSource, onStopTurn, stoppingTurnIds, busy, onLoadHistory, onDecide, onOpenStage, collapseAllSignal }: ChatTimelineProps) {
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<{ message: string; until?: number | "after" }>();
  const [expandedProcesses, setExpandedProcesses] = useState<ReadonlySet<number>>(() => new Set());
  const historyRequest = useRef<AbortController | undefined>(undefined);
  const autoHistory = useRef<number | undefined>(undefined);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [folds] = useState<MessageFolds>(() => new Map());
  const [previews] = useState(() => new Map<string, HandoffView>());
  const [recordFocus, setRecordFocus] = useState<{ id: number; offset?: number } | undefined>(() => recordPositions.get(room.id));
  const inspected = recordFocus?.id;
  const slice = room.history ?? room;
  const [restored] = useState(() => timelinePosition(room.id));
  const source = focusedSource?.roomId === room.id ? focusedSource : undefined;
  const stageTarget = historyTarget?.roomId === room.id ? historyTarget : undefined;
  const external = stageTarget ?? source;
  const [localNavigation, setLocalNavigation] = useState<{ id?: number; external: typeof external }>();
  const navigation = (localNavigation?.external === external ? localNavigation : undefined) ?? stageTarget;
  const destinationId = navigation ? navigation.id : source?.id;
  const revealId = destinationId ?? (!navigation && restored?.reveal ? restored.eventId : undefined);
  const target = useMemo(() => revealId === undefined ? undefined :
    slice.events.find(({ id }) => id === revealId) ??
    (!navigation && (historyError?.until === revealId || !room.history && !room.hasMoreEvents) ? source : undefined),
  [slice.events, revealId, navigation, room.history, room.hasMoreEvents, historyError?.until, source]);
  const cancelHistory = useCallback(() => {
    historyRequest.current?.abort();
    historyRequest.current = undefined;
    autoHistory.current = undefined;
    setLoadingHistory(false);
    setHistoryError(undefined);
  }, []);
  const jump = useCallback((id: number) => {
    cancelHistory();
    setLocalNavigation({ id, external });
  }, [cancelHistory, external]);
  const retryHistory = useCallback(() => {
    cancelHistory();
    setHistoryAttempt((value) => value + 1);
  }, [cancelHistory]);
  useLayoutEffect(cancelHistory, [cancelHistory, external]);
  const roleById = useMemo(() => new Map(roles.map((role) => [role.id, role])), [roles]);
  const roleByHandle = useMemo(() => new Map(roles.map((role) => [normalizeRoleHandle(role.handle), role])), [roles]);
  const { organization, team, mandateEpoch, taskSourceEventId, finalCommitSha, taskBranch } = room.taskState;
  const activeCard = organization?.decision;
  const astraRole = team && roleById.get(team.astraRoleId);
  const partnerId = room.conversationRoleId ?? team?.neonRoleId ?? team?.astraRoleId;
  const partner = partnerId && roleById.get(partnerId);
  const [accepted, setAccepted] = useState<DecisionInput>();
  const [submitting, setSubmitting] = useState(false);
  const deciding = useRef(false);
  const choose = useCallback(async (input: DecisionInput) => {
    if (!onDecide || deciding.current) return;
    deciding.current = true;
    setSubmitting(true);
    try {
      await onDecide(input);
      setAccepted(input);
    } catch { /* The room reports the failed request. */ }
    finally {
      deciding.current = false;
      setSubmitting(false);
    }
  }, [onDecide]);

  const { events, undoneMemory, answers, selections, activeCardEvent } = useMemo(() => {
    const list: RoomEvent[] = [];
    const undoneMemory = new Set(slice.historyContext?.undone);
    const answers = new Map(slice.historyContext?.answers?.map(answer => [answer.cardId, answer]));
    const selections = new Map<number, number>();
    let activeCardEvent: RoomEvent | undefined;
    function trackResult(event: RoomEvent) {
      if (event.kind === "memory.undone") undoneMemory.add((event.payload as MemoryUndonePayload).eventId);
      if (event.kind === "human_message") {
        const answer = event.payload as (DecisionInput & { handoff?: HandoffSelection | true }) | undefined;
        if (answer?.handoff && answer.handoff !== true) selections.set(answer.handoff.replyEventId, answer.handoff.sourceEventId);
        if (answer?.cardId && (answer.optionId || answer.text)) answers.set(answer.cardId, answer);
      }
    }
    if (room.history) room.events.forEach(trackResult);
    for (const event of slice.events) {
      trackResult(event);
      if (activeCard && event.kind === "decision_requested" && (event.payload as DecisionCard).id === activeCard.id) {
        activeCardEvent = event;
      } else if (visibleEvents.has(event.kind) || event.id === target?.id ||
          event.kind === "work_progress" && ["ended","withdrawn","retargeted"].includes((event.payload as {stage:string}).stage)) list.push(event);
    }
    if (target && target.id !== activeCardEvent?.id && !list.some(({ id }) => id === target.id)) {
      if (activeCard && target.kind === "decision_requested" && (target.payload as DecisionCard).id === activeCard.id) activeCardEvent = target;
      else {
        list.push(target);
        list.sort((left, right) => left.seq - right.seq);
      }
    }
    return { events: list, undoneMemory, answers, selections, activeCardEvent };
  }, [room.events, room.history, slice.events, slice.historyContext, target, activeCard]);

  const { linked, narrated } = useMemo(() => matchBriefings(events), [events]);
  const { entries: recordEntries, omitBriefingIds } = useMemo(() => {
    const omitBriefingIds = new Set<number>();
    if (display !== "briefing") {
      const agentTexts = new Set(events
        .filter((event) => event.kind === "agent_message" && event.contentText?.trim())
        .map(({ mandateEpoch, contentText }) => `${mandateEpoch}:${contentText!.trim()}`));
      const filtered = events.filter((event) => {
        if (event.kind !== "briefing" || event.id === target?.id) return true;
        const brief = event.payload as OrganizationState["briefing"] | undefined;
        const summary = brief?.summary?.trim() ?? "";
        if (!summary || !agentTexts.has(`${event.mandateEpoch}:${summary}`)) return true;
        if (!brief?.verification && !brief?.files?.length) return false;
        omitBriefingIds.add(event.id);
        return true;
      });
      return { entries: filtered as TimelineEntry[], omitBriefingIds };
    }
    const result: TimelineEntry[] = [];
    const directRequests = new Set(events.filter((event) => event.kind === "human_message" &&
      findRoleMentions(event.contentText?.trimStart() ?? "")[0]?.start === 0).map(({ id }) => id));
    const briefs = new Map<number, Set<string>>();
    for (const event of events) {
      if (event.kind !== "briefing") continue;
      const texts = briefs.get(event.mandateEpoch) ?? new Set<string>();
      texts.add((event.payload as OrganizationState["briefing"])?.summary.trim() ?? "");
      briefs.set(event.mandateEpoch, texts);
    }
    let previousProcess: string | undefined;
    for (const event of events) {
      const payload = event.payload as ProcessPayload | undefined;
      const focused = target?.id === event.id || inspected === event.id;
      if (!focused && (event.kind === "work_audit" || (event.payload as {audience?:string} | undefined)?.audience === "progress")) continue;
      if (!focused && event.kind === "technical_result" && narrated.has(event.id)) continue;
      if (target && event.kind === "briefing" && linked.get(event.id)?.id === target.id) continue;
      const isAgent = event.kind === "agent_message";
      const role = roleById.get(event.actorId);
      const neon = event.actorId === team?.neonRoleId || role?.handle === "neon";
      const astra = event.actorId === team?.astraRoleId || role?.handle === "astra";
      const direct = payload?.sideDiscussion || payload?.handoff || !payload?.instanceId && payload?.requestEventId !== undefined && directRequests.has(payload.requestEventId);
      const agentError = payload?.emptyFailure || payload?.stopReason && payload.stopReason !== "end_turn";
      const brief = isAgent && neon && !direct && !agentError ? briefs.get(event.mandateEpoch) : undefined;
      if (!focused && (event.kind === "human_message" && payload?.cardId ||
        brief?.has((event.contentText ?? "").trim()))) continue;
      const verification = event.kind === "commit_created" ||
        event.kind === "test_result" && !payload?.timedOut && !payload?.signal && !payload?.code;
      const process = verification ? `${event.mandateEpoch}:delivery`
        : isAgent && !direct && !agentError && (payload?.instanceId || brief || astra && payload?.requestEventId !== undefined)
          ? `${event.mandateEpoch}:background`
          : undefined;
      if (process && !focused) {
        const previous = result.at(-1);
        if (previousProcess === process && Array.isArray(previous)) previous.push(event);
        else result.push([event]);
        previousProcess = process;
      } else {
        result.push(event);
        previousProcess = undefined;
      }
    }
    return { entries: result, omitBriefingIds };
  }, [display, events, roleById, team, target, narrated, linked, inspected]);

  // 对话与工作记录共享事件窗口，原件只在所属面板定位。生成中的增量不重分历史消息。
  const { entries, publicIds, work } = useMemo(() => {
    const entries: RoomEvent[] = [];
    const publicIds = new Set<number>();
    const summaries = new Set<string>();
    const delivered = new Set<number>();
    for (const event of events) if (event.kind === "briefing") {
      const data = event.payload as {summary:string; taskSourceEventId?: number};
      summaries.add(event.mandateEpoch + ":" + data.summary.trim());
      if (data.taskSourceEventId) delivered.add(data.taskSourceEventId);
    }
    const addressed = new Set(events.filter(e => e.kind === "human_message" &&
      hasExplicitRecipient(e.contentText ?? "")).map(e => e.id));
    for (const event of events) {
      const info = event.payload as (ProcessPayload & {audience?: string}) | undefined;
      if (event.kind === "human_message") {
        if (info?.cardId && event.id !== target?.id) continue;
      } else if (event.kind === "agent_message") {
        if (!event.contentText?.trim() || info?.audience === "progress" || info?.instanceId) continue;
        if (!info?.sideDiscussion && !info?.handoff &&
            (info?.nodeId || info?.requestEventId && event.actorId === team?.astraRoleId && !addressed.has(info.requestEventId) ||
             summaries.has(event.mandateEpoch + ":" + event.contentText.trim()))) continue;
      } else if (event.kind === "technical_result") {
        const task = (event.payload as {taskSourceEventId?:number}).taskSourceEventId;
        if ((narrated.has(event.id) || task && delivered.has(task)) && target?.id !== event.id) continue;
      } else if (event.kind === "briefing") {
        if (target && linked.get(event.id)?.id === target.id) continue;
      } else continue;
      publicIds.add(event.id);
      entries.push(event);
    }
    const work = recordEntries.filter(entry => {
      if (Array.isArray(entry)) return true;
      if (entry.kind === "human_message") return false;
      if (entry.kind === "agent_message" && entry.id !== target?.id &&
          summaries.has(entry.mandateEpoch + ":" + entry.contentText?.trim()) && !publicIds.has(entry.id)) return false;
      if (entry.kind !== "agent_message" || !publicIds.has(entry.id)) return true;
      const data = entry.payload as (ProcessPayload & {activity?:TurnActivity; timing?:TurnTiming; configOptions?:ConfigOption[]}) | undefined;
      return data?.activity || data?.timing || data?.handoff || data?.configOptions?.length || memorySources(entry).length ||
        data?.stopReason && data.stopReason !== "end_turn";
    });
    return { entries, publicIds, work };
  }, [recordEntries, events, narrated, linked, target, team?.astraRoleId]);
  const workTarget = target && !publicIds.has(target.id) ? target : undefined;
  const [recordLimit, setRecordLimit] = useState(12);
  const inspect = useCallback((id: number) => {
    setRecordFocus({ id });
    onRecords?.();
  }, [onRecords]);
  useLayoutEffect(() => {
    if (!workTarget) return;
    if (workTarget.kind === "decision_requested" && activeCardEvent?.id === workTarget.id) onShowPlan?.();
    else inspect(workTarget.id);
  }, [workTarget?.id, activeCardEvent?.id, inspect, onShowPlan, navigation]);
  useLayoutEffect(() => {
    if (workRecords === null || !inspected) return;
    const root = workRecords ?? document;
    const current = root.querySelector<HTMLElement>(`[data-work-id="${inspected}"] #event-${inspected}, [data-work-id="${inspected}"] #receipt-${inspected}`)
      ?? root.querySelector<HTMLElement>(`[data-work-id="${inspected}"]`);
    if (!current) return;
    const scroller = current.closest<HTMLElement>(".mh-inspector-scroll");
    if (recordFocus?.offset === undefined) current.scrollIntoView({ block: "nearest" });
    if (!document.activeElement?.closest('[role="listbox"]') && recordFocus?.offset === undefined) current.focus({ preventScroll: true });
    if (!scroller) return;
    const offset = () => current.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    if (recordFocus?.offset !== undefined) scroller.scrollTop += offset() - recordFocus.offset;
    function save() {
      recordPositions.delete(room.id);
      recordPositions.set(room.id, { id: inspected!, offset: offset() });
      if (recordPositions.size > 80) recordPositions.delete(recordPositions.keys().next().value!);
    }
    save();
    scroller.addEventListener("scroll", save, { passive: true });
    return () => scroller.removeEventListener("scroll", save);
  }, [room.id, workRecords, recordFocus, inspected]);
  // 定位工作原件时，对话窗口停在同一段对话，焦点则留在工作面板。
  const focusMessage = workTarget ? entries.find(event => event.id > workTarget.id) ?? entries.at(-1) : target;
  const timeline = useTimelineWindow(room.id, display, entries, destinationId !== undefined ? focusMessage : undefined,
    navigation ?? workTarget);
  const destination = navigation ? navigation.id : destinationId ?? timeline.restoreEventId;
  const until = onLoadHistory && destination !== undefined && !target && (room.history || room.hasMoreEvents) &&
    !slice.events.some(event => event.id === destination) ? destination : undefined;
  async function readMore(to?: number | "after") {
    if (!onLoadHistory || to === undefined && !slice.hasMoreEvents || historyRequest.current) return;
    const request = new AbortController();
    historyRequest.current = request;
    if (typeof to !== "number") timeline.holdPosition();
    setLoadingHistory(true);
    setHistoryError(undefined);
    try {
      const loaded = await onLoadHistory(to, request.signal);
      if (!loaded && to !== undefined && !request.signal.aborted) {
        setHistoryError({ message: "历史加载已中断，请重试。", until: to });
      }
    } catch (error) {
      if (!request.signal.aborted) setHistoryError({ message: errorText(error), until: to });
    } finally {
      if (historyRequest.current === request) historyRequest.current = undefined;
      if (!request.signal.aborted) setLoadingHistory(false);
    }
  }

  useLayoutEffect(() => () => historyRequest.current?.abort(), []);
  useEffect(() => {
    if (until === undefined) {
      autoHistory.current = undefined;
      return;
    }
    if (loadingHistory || autoHistory.current === until) return;
    const timer = window.setTimeout(() => {
      autoHistory.current = until;
      void readMore(until);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [until, loadingHistory, onLoadHistory, historyAttempt, navigation]);

  function trackScroll({ currentTarget }: UIEvent<HTMLDivElement>) {
    if (!timeline.trackScroll(currentTarget) || historyError || until !== undefined) return;
    if (currentTarget.scrollTop < 72 && slice.hasMoreEvents) void readMore();
    else if (room.history?.hasNewerEvents && currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 72) void readMore("after");
  }

  const disabled = submitting || busy || !!room.hasActiveJob || !onDecide;
  const decisionProps = useCallback((cardId: string) => {
    return {
      active: activeCard?.id === cardId,
      answer: answers.get(cardId) ?? (accepted?.cardId === cardId ? accepted : undefined),
      disabled,
      onDecide: choose,
    };
  }, [activeCard?.id, accepted, answers, disabled, choose]);
  const { start, end } = timeline.range;
  const toggleProcess = useCallback((id: number) => setExpandedProcesses((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  }), []);
  const historyRows = useMemo(() => entries.slice(start, end).map(event => {
    const data = event.payload as { recipientRoleId?: string; authorRoleId?: string } | undefined;
    const result = linked.get(event.id);
    const author = event.kind === "technical_result" || result ? astraRole :
      roleById.get(data?.authorRoleId ?? event.actorId);
    return <div key={event.id} data-timeline-row={event.id} className="mh-timeline-row">
      <ChatMessage event={event} role={author} recipient={data?.recipientRoleId ? roleById.get(data.recipientRoleId) : undefined}
        rolesByHandle={roleByHandle} operator={operator} display={display} focused={event.id === target?.id}
        folds={folds} resultEvent={result} collapseAllSignal={collapseAllSignal} />
    </div>;
  }), [entries, start, end, linked, astraRole, roleById, roleByHandle, operator, display, target?.id, folds, collapseAllSignal]);

  const workRows = useMemo(() => {
    if (workRecords === null) return [];
    // 深跳后展示同一时段的相邻工作，避免把过去的决定和最新一轮混排。
    const selected = inspected ? work.findIndex(entry => timelineEntryId(entry) === inspected) : -1;
    const first = Math.max(0, Math.min(work.length - recordLimit, selected === -1 ? work.length : selected - Math.floor(recordLimit / 2)));
    const latest = work.slice(first, first + recordLimit).reverse();
    return latest.map(entry => {
      const id = timelineEntryId(entry);
      const renderEvent = (event: RoomEvent, mode = display) =>
        <TimelineEvent key={event.id} event={event} roles={roleById} rolesByHandle={roleByHandle} display={mode}
          operator={operator} isReply={publicIds.has(event.id)} focused={event.id === target?.id}
          currentBranch={event.kind === "commit_created" && event.contentText === finalCommitSha ? taskBranch : undefined}
          onOpenSource={onOpenSource} undoneMemory={undoneMemory.has(event.id)}
          decision={event.kind === "decision_requested" ? decisionProps((event.payload as DecisionCard).id) : undefined}
          resultEvent={linked.get(event.id)}
          omitBriefingSummary={omitBriefingIds.has(event.id)} folds={folds} collapseAllSignal={collapseAllSignal} />;
      if (Array.isArray(entry)) {
        const agent = entry[0]!.kind === "agent_message" ? entry[0] : undefined;
        const grouped = agent && entry.some(event => event.actorId !== agent.actorId ||
          (event.payload as ProcessPayload)?.instanceId !== (agent.payload as ProcessPayload)?.instanceId);
        const label = grouped ? "并行执行" : agent ? `@${roleById.get(agent.actorId)?.handle ?? agent.actorId}` : "验证与交付";
        const last = entry.at(-1)!;
        const payload = last.payload as ProcessPayload | undefined;
        const currentTask = payload?.requestEventId !== undefined ? payload.requestEventId === taskSourceEventId : last.mandateEpoch === mandateEpoch;
        const nodeId = payload?.nodeId ?? payload?.instanceId;
        const node = currentTask ? organization?.nodes.find(({ id, tier, roleId }) => nodeId
          ? id === nodeId : tier !== "subagent" && roleId === last.actorId) : undefined;
        const stage = node || currentTask && !agent && organization ? onOpenStage : undefined;
        const expanded = expandedProcesses.has(id);
        return <div key={id} data-work-id={id} data-selected={id === inspected || undefined} tabIndex={-1} className="mh-work-row">
          <ProcessCapsule label={`${label} · ${entry.length} 条执行记录`}
            onOpenStage={grouped && currentTask ? onShowPlan : stage} nodeId={node?.id} expanded={expanded} onToggle={() => toggleProcess(id)} />
          {expanded && <div className="mh-process-history">{entry.map((event) => renderEvent(event, "timeline"))}</div>}
        </div>;
      }
      return <div key={id} data-work-id={id} data-selected={id === inspected || undefined} tabIndex={-1} className="mh-work-row">
        {renderEvent(entry)}
        {id === proposalId && onShowPlan && <button type="button" className="mh-review-plan" onClick={onShowPlan}>
          <ListChecks size={15} /> 核对方案 #{entry.seq} 和执行目标 <ArrowRight size={14} />
        </button>}
      </div>;
    });
  }, [work, workRecords, recordLimit, inspected, publicIds, roleById, roleByHandle, organization, mandateEpoch, taskSourceEventId, onOpenStage,
    display, operator, target?.id, finalCommitSha, taskBranch, onOpenSource, undoneMemory, decisionProps, omitBriefingIds,
    linked, folds, collapseAllSignal, expandedProcesses, toggleProcess, proposalId, onShowPlan]);
  const historyBusy = loadingHistory || until !== undefined && autoHistory.current !== until;
  const background: LiveTurn[] = [];
  const foreground: LiveTurn[] = [];
  for (const turn of room.liveTurns) {
    const inBackground = turn.nodeId &&
      !organization?.nodes.some(node => node.id === turn.nodeId && node.tier === "neon");
    (inBackground ? background : foreground).push(turn);
  }
  const controls = useMemo<AnswerControls>(() => ({
    onQuote, onLocate: jump, onRecords: inspect, onTaskDiff, taskSourceEventId, diffCommit: room.taskState.worktreePath ? finalCommitSha : undefined,
    neonId: team?.neonRoleId ?? roleByHandle.get("neon")?.id,
  }), [onQuote, jump, inspect, onTaskDiff, taskSourceEventId, room.taskState.worktreePath, finalCommitSha, team?.neonRoleId, roleByHandle]);
  const blocked = room.archivedAt != null || !onSend ? "房间已归档，恢复后可接手。"
    : busy || room.hasActiveJob || room.liveTurns.length || room.queue?.length || room.status !== "idle" ||
      activeCard || room.taskState.processCheck ? "房间空闲后可选择接手。" : undefined;
  const liveHandoff = foreground.find(turn => turn.handoff);
  const recent = room.events.findLast(event => event.kind === "human_message" || event.kind === "agent_message" &&
    !(event.payload as ProcessPayload | undefined)?.instanceId);
  const receipt = recent?.kind === "agent_message" && (recent.payload as ProcessPayload | undefined)?.handoff;
  const current = <div className="mh-work-current">
    {!!room.queue?.length && onCancelQueued && <section className="mh-queued-messages" aria-label="消息队列">
      <div><strong>排队 {room.queue.length}</strong>
        <button type="button" className="button secondary" disabled={busy} onClick={() => onCancelQueued()}>清空队列</button>
      </div>
      <ol>{room.queue.map((item) => <li key={item.id}>
        <span title={item.text}>{item.text || "含附件的消息"}</span>
        <small>{item.roleIds.map((id) => `@${roles.find((role) => role.id === id)?.handle ?? id}`).join("、")}</small>
        <button type="button" className="icon-button" disabled={busy} aria-label={`取消排队消息 ${item.text || "含附件的消息"}`}
          title="取消排队" onClick={() => onCancelQueued(item.id)}><X size={13} aria-hidden="true" /></button>
      </li>)}</ol>
    </section>}
    {activeCard && <DecisionNotice key={activeCard.id} card={activeCard} event={activeCardEvent}
      focused={!!activeCardEvent && activeCardEvent.id === target?.id} {...decisionProps(activeCard.id)} />}
    {background.length > 0 && <BackgroundTurns turns={background} roles={roleById} organization={organization}
      onShowPlan={onShowPlan} onOpenStage={onOpenStage} onStopTurn={onStopTurn} stoppingTurnIds={stoppingTurnIds} />}
    {liveHandoff?.handoff ? <Suspense fallback={null}><Handoff turnId={liveHandoff.turnId} receipt={liveHandoff.handoff} /></Suspense> :
      !workRecords && recent && receipt && <Suspense fallback={null}><Handoff reply={recent} receipt={receipt} /></Suspense>}
    {foreground.map(turn => <div key={turn.turnId} className="mh-active-work">
      <div className="mh-stage-state" data-active-turn={turn.turnId}><span>{turnLabel(turn)}</span><LiveElapsed startedAt={turn.startedAt} /></div>
      {!turn.phase && <ActivityRail activity={turn} live startedAt={turn.startedAt} expanded={display === "full"} />}
    </div>)}
  </div>;
  const records = <div className="mh-activity-log" aria-label="工作记录">
    {workRows}
    {work.length > recordLimit ? <button type="button" className="button secondary" onClick={() => setRecordLimit(n => n + 12)}>查看更多记录</button>
      : slice.hasMoreEvents && onLoadHistory ? <button type="button" className="button secondary" disabled={historyBusy} onClick={() => void readMore()}>加载更早记录</button>
      : !workRows.length && <p className="mh-inspector-empty">暂无执行记录。</p>}
  </div>;
  const navigator = <RoomNavigator roomId={room.id} latestEventId={room.events.at(-1)?.id} prefetch={room.hasMoreEvents && !room.history}
    readingEventId={workTarget && timeline.readingEventId === focusMessage?.id ? workTarget.id : timeline.readingEventId}
    onJump={jump} pendingId={navigation && !target ? until : undefined}
    failure={navigation && !target ? historyError?.message : undefined} onRetry={retryHistory} />;
  return <HandoffActions.Provider value={{ roomId: room.id, previews, astraId: astraRole?.id, onOpen: onOpenSource,
    onSend, blocked, selections, holdPosition: timeline.holdPosition }}>
    <AnswerActions.Provider value={controls}>
    {toolbar && <div className="mh-talk-heading">{toolbar}{navigator}{appearance}</div>}
    <section className="mh-timeline" aria-label="房间消息" data-display={display}>
    <div className="mh-timeline-scroll" ref={timeline.view} onScroll={trackScroll} tabIndex={0}>
      <div className="mh-timeline-content" ref={timeline.content}>
        {slice.hasMoreEvents && onLoadHistory && <div className="mh-history-start">
          <button type="button" className="button secondary" disabled={historyBusy} onClick={() => { void readMore(until); }}>
            {historyBusy ? "正在加载历史…" : "加载更早消息"}
          </button>
          {historyError && historyError.until !== "after" && <p role="alert">{historyError.message}</p>}
        </div>}
        {room.openingHistory && !room.history && <p role="status">正在加载最新消息…</p>}
        {!room.openingHistory && entries.length === 0 && !activeCard && room.liveTurns.length === 0 && <div className="mh-chat-empty">
          <span><MessageSquare size={22} aria-hidden="true" /></span>
          <strong>{room.archivedAt ? "已归档的会话" : partner ? "和 " + partner.displayName + " 开始对话" : "开始对话"}</strong>
          {room.archivedAt ? <p>恢复会话后可以继续发送消息。</p> : <>
            <p>{partner ? "说说这次的目标，或接着上次的工作。" : "输入 @ 点名角色，或在团队配置里选定负责人。"}</p>
            {astraRole && <p>例如「{partnerId !== astraRole.id && "@" + astraRole.handle + " "}继续昨天的报表排查，下一步做什么？」</p>}
            <div className="mh-chat-empty-hints">
              <span><kbd>@</kbd> 点名角色</span>
              <span><kbd>Enter</kbd> 发送</span>
              <span><kbd>Shift</kbd> + <kbd>Enter</kbd> 换行</span>
            </div>
          </>}
        </div>}
        <div className="mh-timeline-history" ref={timeline.history}>
          {timeline.before > 0 && <div style={{ height: timeline.before }} aria-hidden="true" />}
          {historyRows}
          {timeline.after > 0 && <div style={{ height: timeline.after }} aria-hidden="true" />}
        </div>
        {room.history?.hasNewerEvents && onLoadHistory && <div className="mh-history-start">
          <button type="button" className="button secondary" disabled={historyBusy} onClick={() => { void readMore("after"); }}>
            {historyBusy ? "正在加载历史…" : "加载较新消息"}
          </button>
          {historyError?.until === "after" && <p role="alert">{historyError.message}</p>}
        </div>}
        {foreground.map(turn => <LiveMessage key={turn.turnId} turn={turn} role={roleById.get(turn.roleId)}
          rolesByHandle={roleByHandle} stopping={stoppingTurnIds?.has(turn.turnId) ?? false}
          onStop={onStopTurn} collapseAllSignal={collapseAllSignal} />)}
      </div>
    </div>
    {!toolbar && navigator}
    {(timeline.showLatest || room.history?.hasNewerEvents) && <button type="button" className="button secondary mh-latest-button" aria-label="滚动到底部" title="滚动到底部" onClick={() => {
      cancelHistory();
      setLocalNavigation({ external });
      if (room.history) void onLoadHistory?.("latest");
      timeline.jumpToLatest();
    }}>
      <ArrowDown size={16} aria-hidden="true" />
    </button>}
  </section>
    {workTop && createPortal(current, workTop)}
    {workRecords && createPortal(records, workRecords)}
    {workTop === undefined && workRecords === undefined && <aside aria-label="工作面板">{current}{records}</aside>}
    </AnswerActions.Provider>
  </HandoffActions.Provider>;
}

interface Mention {
  start: number;
  end: number;
  query: string;
}

const mentionPrefix = /(?<![A-Za-z0-9._%+@-])@([^\s@`"'，。；、：！？,;:!?]*)$/u;
const mentionSuffix = /^[^\s@`"'，。；、：！？,;:!?]*/u;
const roleQuery = new RegExp(`^(?:${roleHandlePattern})?$`, "u");
const MarkdownComposer = lazy(() => import("./MarkdownComposer.js").then(({ MarkdownComposer }) => ({ default: MarkdownComposer })));

function mentionAt(text: string, caret: number): Mention | undefined {
  const masked = maskRoleMentionCode(text);
  const match = mentionPrefix.exec(masked.slice(0, caret));
  if (!match) return;
  return { start: match.index, end: caret + (mentionSuffix.exec(masked.slice(caret))?.[0].length ?? 0), query: match[1]! };
}

export interface ComposerHandle {
  quoteReply(quote: DraftQuote, explainWith?: string): void;
  insertReviewDraft(text: string, taskHead?: string): void;
  focus(): void;
}

interface ComposerProps {
  onModel?(roleId: string): void;
  plan?: ProposalView;
  onShowPlan?(): void;
  showPlanLink?: boolean;
  room: RoomDetail;
  roles: RoleProfile[];
  sending: boolean;
  onSend: (draft: MessageDraft) => Promise<void>;
  ref?: Ref<ComposerHandle>;
}

export function Composer(props: ComposerProps) {
  return <RoomComposer key={props.room.id} {...props} />;
}

function RoomComposer({ room, roles, sending, onSend, ref, plan, showPlanLink, onShowPlan, onModel }: ComposerProps) {
  const [draftStore] = useState(() => roomDraft(room.id));
  const { content: { text, reviewTaskHead, recipient: draftRecipient, recipientRoleId, quote }, images, references, phase, error } =
    useSyncExternalStore(draftStore.subscribe, draftStore.read, draftStore.read);
  const [caret, setCaret] = useState<number | undefined>(0);
  const [index, setIndex] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [composing, setComposing] = useState(false);
  const [source, setSource] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [mentionLeft, setMentionLeft] = useState(0);
  const editor = useRef<EditorView>(null);
  const media = useComposerMedia(draftStore);
  const encoding = phase === "encoding";
  const listId = useId();
  const currentMention = !dismissed && !composing && focused && caret !== undefined ? mentionAt(text, caret) : undefined;
  const query = currentMention?.query ?? "";
  const normalizedQuery = normalizeRoleHandle(query);
  const matches = currentMention && roleQuery.test(query) ? roles.filter(({ handle, displayName }) =>
    normalizeRoleHandle(handle).includes(normalizedQuery) || normalizeRoleHandle(displayName).includes(normalizedQuery)) : [];
  const fileOptions = useFileSuggestions(room.id, query, room.taskState.worktreePath);
  const optionCount = matches.length + fileOptions.files.length;
  const highlight = Math.min(index, Math.max(0, optionCount - 1));
  const expanded = !!currentMention;
  const activeOptionId = expanded && optionCount ? `${listId}-${highlight}` : undefined;
  const hasContent = !!text.trim() || images.length > 0;
  const { team, organization: org } = room.taskState;
  const address = reviewTaskHead || draftRecipient === "team" ? { recipient: "team" as const } : { recipientRoleId };
  const route = resolveMessageRoutePreview({ text: composing ? "" : text, ...address }, roles, room,
    { conversationRoleId: room.conversationRoleId });
  const explicitRecipient = !composing && hasExplicitRecipient(text);
  const leads = useMemo(() => [team?.astraRoleId, team?.neonRoleId]
    .map(id => roles.find(role => role.id === id)).filter(role => role !== undefined), [roles, team]);
  const others = useMemo(() => roles.filter(role => !leads.includes(role)), [roles, leads]);
  const staleReview = !!reviewTaskHead && reviewTaskHead !== room.taskState.finalCommitSha;
  const soloReview = !!reviewTaskHead && !!team && !team.neonRoleId && !explicitRecipient;
  const directReview = !!reviewTaskHead && route.kind === "direct" && !soloReview;
  const invalidRoute = staleReview || directReview || route.kind === "invalid";
  const astraRole = leads.find(({ id }) => id === team?.astraRoleId);
  const workTarget = astraRole && !reviewTaskHead && route.kind !== "invalid" &&
    (!(explicitRecipient || recipientRoleId) || route.roleId === astraRole.id);
  const canStartWork = !!workTarget && (!org || org.phase === "done") &&
    !room.taskState.processCheck && !room.hasActiveJob && room.status === "idle";
  const queueSend = room.hasActiveJob && route.kind === "neon" && !org?.decision;
  const activeWork = org && room.hasActiveJob && org.phase !== "done" && !org.decision &&
    !org.engineering?.publishing && !org.engineering?.result && !reviewTaskHead &&
    ["discussing", "coding", "auditing"].includes(room.status);
  const canSupplement = activeWork && hasContent && (route.kind === "neon" || route.kind === "direct" &&
    [team?.neonRoleId, team?.astraRoleId].includes(route.roleId));
  const canSteer = activeWork && (queueSend || hasContent && route.kind === "direct" && route.roleId === astraRole?.id) &&
    !org.nodes.some(node => node.workerSetup?.status === "running") && room.taskState.setup?.status !== "running";
  const sendDisabled = sending || !!phase || composing || !hasContent || invalidRoute || room.status === "stopping";
  const recipient = route.kind !== "invalid" ? roles.find(({ id }) => id === route.roleId) : undefined;
  const model = recipient && (room.sessions.find(item => item.roleId === recipient.id)?.override?.model ?? recipient.model);
  const intent = recipient && team && !reviewTaskHead && !composing && !room.hasActiveJob && delegationIntent(text,roles,recipient);
  const mention = (id: string) => "@" + roles.find(role => role.id === id)?.handle;
  const assignment = intent && intent.delegation;
  const approving = !composing && !reviewTaskHead && recipient &&
    (recipient.id === astraRole?.id || recipient.id === team?.neonRoleId || recipient.id === plan?.proposal?.roleId) &&
    conversationApproval(dialogueText(text, recipient.handle)) && !explicitWorktree(text);
  const reviewOriginal = approving && plan?.proposal?.requireExplicitReview;
  const approval = approving && !reviewOriginal ? plan?.proposal : undefined;
  const waitingForPlan = approving && (plan?.loading || !!plan?.error);
  const destination = approval && plan?.selected;
  const routeLabel = approval ? "执行方案 · @" + astraRole?.handle
    : assignment ? "派给 " + assignment.workerRoleIds.map(mention).join("、") +
      (assignment.reviewerRoleId ? " · " + mention(assignment.reviewerRoleId) + " 审查" : "") +
      (intent.newBranch !== undefined ? " · 新建分支" : "")
    : soloReview && recipient ? `修订任务 · @${recipient.handle}`
    : route.kind === "direct" && recipient ? `直聊 @${recipient.handle}`
    : recipient ? `团队 · @${recipient.handle}` : "未选择接收方";
  const hint = staleReview ? "批注所基于的提交已变更，请核对后重新选择。"
    : directReview ? "任务批注由团队接收。请移除收件人点名，或取消沿用原提交。"
    : route.kind === "invalid" ? route.message
    : reviewOriginal ? "本房间的原方案需在「进展」中核对后手动执行。" : "";
  const lastHumanText = useMemo(() =>
    room.events.findLast((event) => event.kind === "human_message" && !(event.payload as DecisionInput | undefined)?.cardId && !!event.contentText?.trim())?.contentText ?? "", [room.events]);

  function positionMentions() {
    const view = editor.current;
    if (!expanded || !view) return;
    const { left, width } = view.dom.getBoundingClientRect();
    const position = view.coordsAtPos(view.state.selection.main.head, -1);
    const limit = Math.max(8, width - 328);
    setMentionLeft(Math.max(8, Math.min(position ? position.left - left - 12 : 8, limit)));
  }

  useLayoutEffect(() => {
    if (expanded) positionMentions();
  }, [expanded, text, caret, source]);

  useLayoutEffect(() => {
    if (activeOptionId) document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" });
  }, [activeOptionId]);

  function updateText(value: string, taskHead = draftStore.read().content.reviewTaskHead) {
    const { content } = draftStore.read();
    if (!value.trim()) taskHead = undefined;
    if (value !== content.text || taskHead !== content.reviewTaskHead) {
      draftStore.update({ content: { ...content, text: value, reviewTaskHead: taskHead }, error: undefined });
    }
  }

  function trackSelection(position: number | undefined) {
    setCaret(position);
    setIndex(0);
    setDismissed(false);
  }

  function edit(view: EditorView, from: number, to: number, insert: string) {
    const content = view.state.toText(insert);
    view.focus();
    view.dispatch({ changes: { from, to, insert: content }, selection: { anchor: from + content.length }, scrollIntoView: true,
      userEvent: "input.complete" });
  }

  function insertAtCaret(value: string, replace?: Mention) {
    const view = editor.current;
    if (!view || view.compositionStarted) return;
    const start = replace?.start ?? view.state.selection.main.from;
    const end = replace?.end ?? view.state.selection.main.to;
    const prefix = /[A-Za-z0-9._%+@-]$/u.test(view.state.sliceDoc(Math.max(0, start - 1), start)) ? " " : "";
    edit(view, start, end, prefix + value);
  }

  function selectRole(role: RoleProfile) {
    if (!currentMention || caret === undefined) return;
    const token = findRoleMentions(text).find(({ start, end }) => start === currentMention.start && end >= caret);
    insertAtCaret(`@${role.handle} `, { ...currentMention, end: token?.end ?? caret });
  }

  function selectFile(file: RoomFileReference) {
    const view = editor.current;
    if (!view || view.compositionStarted || !currentMention || !media.addReference(file)) return;
    const { start, end } = currentMention;
    edit(view, start, end, "");
  }

  function insertReviewDraft(value: string, taskHead?: string) {
    const { content } = draftStore.read();
    const next = content.text.startsWith(value) ? content.text : content.text.trim() ? `${value}\n\n---\n\n${content.text}` : value;
    if (next !== content.text || taskHead !== content.reviewTaskHead) {
      draftStore.update({ content: { ...content, text: next, reviewTaskHead: taskHead }, error: undefined });
    }
    requestAnimationFrame(() => {
      const view = editor.current;
      if (!view || !view.state.doc.eq(view.state.toText(next))) return;
      view.focus();
      view.dispatch({ selection: { anchor: view.state.toText(value).length }, scrollIntoView: true });
    });
  }

  function quoteReply(next: DraftQuote, explainWith?: string) {
    const { content } = draftStore.read();
    if (explainWith && (content.reviewTaskHead || hasExplicitRecipient(content.text))) {
      draftStore.update({ error: "草稿已指定收件人或任务批注。请先处理草稿，再请 Neon 解释。" });
      return;
    }
    draftStore.update({ content: { ...content, quote: next, ...(explainWith && {
      recipient: undefined, recipientRoleId: explainWith,
      text: content.text || "请用通俗的话解释这条答复，说明依据和还没验证的地方。",
    }) }, error: undefined });
    editor.current?.focus();
  }

  useImperativeHandle(ref, () => ({ insertReviewDraft, quoteReply, focus: () => editor.current?.focus() }));

  function cancelReviewBase() {
    draftStore.update({ content: { text, recipient: draftRecipient, recipientRoleId, quote } });
  }

  function selectRecipient(roleId?: string) {
    draftStore.update({ content: { ...draftStore.read().content, recipient: roleId ? undefined : "team", recipientRoleId: roleId }, error: undefined });
    editor.current?.focus();
  }

  async function submit(mode?: "steer" | "work" | "supplement") {
    const submitted = draftStore.read();
    if (sendDisabled || editor.current?.compositionStarted || submitted.phase ||
        (mode === "steer" && !canSteer) || (mode === "work" && !canStartWork) || (mode === "supplement" && !canSupplement)) return;
    if (waitingForPlan || approval && !destination) {
      onShowPlan?.();
      return;
    }
    const draft: MessageDraft = {
      text: submitted.content.text, reviewTaskHead, ...address,
      ...(assignment && !mode && { requestId:crypto.randomUUID() }),
      ...(quote && { sourceEventIds: [quote.id] }),
      ...(approval && destination ? { mode: "work" as const, proposal: { eventId: approval.eventId, ...destination },
        requestId: crypto.randomUUID() }
        : mode === "steer" || mode === "supplement" ? { mode, expectedEpoch: room.taskState.mandateEpoch }
        : mode === "work" || soloReview ? { mode: "work" as const }
        : queueSend ? { mode: "queue" } : {}),
      ...(submitted.references.length > 0 && { fileReferences: submitted.references }),
    };
    if (!draftStore.update({ phase: submitted.images.length ? "encoding" : "sending", error: undefined })) return;
    try {
      if (submitted.images.length) {
        draft.attachments = await encodeDraftImages(submitted.images);
        if (!draftStore.update({ phase: "sending" })) return;
      }
      await onSend(draft);
      const latest = draftStore.read();
      const unchanged = latest.content === submitted.content && !editor.current?.compositionStarted;
      draftStore.update({
        content: unchanged ? { text: "" } : latest.content,
        images: latest.images.filter((image) => !submitted.images.includes(image)),
        references: latest.references.filter((reference) => !submitted.references.includes(reference)),
      });
      if (unchanged) setCaret(0);
    } catch (cause) {
      draftStore.update({ error: errorText(cause) });
    } finally {
      draftStore.update({ phase: undefined });
    }
  }

  function handleKey(event: KeyboardEvent, view: EditorView) {
    if (composing) return false;
    const mod = event.ctrlKey || event.metaKey;
    if (!expanded && !view.state.doc.length && lastHumanText && event.key === "ArrowUp" && !event.shiftKey && !event.altKey && !mod) {
      edit(view, 0, 0, lastHumanText);
      return true;
    }
    if (expanded) {
      if (optionCount > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        setIndex((highlight + (event.key === "ArrowDown" ? 1 : optionCount - 1)) % optionCount);
        return true;
      }
      if (optionCount > 0 && !event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
        if (highlight < matches.length) selectRole(matches[highlight]!);
        else selectFile(fileOptions.files[highlight - matches.length]!);
        return true;
      }
      if (fileOptions.loading && !event.shiftKey && event.key === "Enter") {
        return true;
      }
      if (event.key === "Escape") {
        setDismissed(true);
        return true;
      }
    }
    return false;
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit();
  }

  return <div className="mh-composer-wrap">
    <form className="mh-composer" onSubmit={handleSubmit} data-image-drag={dragging || undefined}
      onPasteCapture={(event) => {
        const { clipboardData } = event;
        const files = Array.from(clipboardData.files).filter(({ type }) => type.startsWith("image/"));
        if (!files.length) for (const item of clipboardData.items) {
          if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
          const file = item.getAsFile();
          if (file) files.push(file);
        }
        if (!files.length) return;
        if (!clipboardData.getData("text/plain")) event.preventDefault();
        media.addImages(files);
      }} onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(true);
      }} onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
      }} onDropCapture={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(false);
        media.addImages(Array.from(event.dataTransfer.files));
      }}>
      {quote && <div className="mh-draft-quote">
        <span title={quote.label}>引用 #{quote.id} · {quote.label}</span>
        <button type="button" className="icon-button" aria-label="移除引用" onClick={() =>
          draftStore.update({ content: { ...draftStore.read().content, quote: undefined } })}><X size={14} /></button>
      </div>}
      {reviewTaskHead && <div className="mh-review-base" data-stale={staleReview || undefined}>
        <span>{staleReview ? "原批注提交 " : "基于本任务提交 "}<code title={reviewTaskHead}>{reviewTaskHead.slice(0, 12)}</code>{staleReview ? " 已失效" : " 修订"}</span>
        <div className="mh-review-base-actions">
          <button type="button" className="icon-button" aria-label="取消沿用当前任务提交" title="取消沿用当前任务提交"
            onClick={cancelReviewBase}><X size={13} aria-hidden="true" /></button>
        </div>
      </div>}
      {hint && <p className="mh-composer-error" role="status">{hint}</p>}
      <div className="mh-composer-field" data-composing={composing || undefined} onScrollCapture={positionMentions}>
        <Suspense fallback={<div className="mh-composer-input" aria-busy="true" />}>
          <MarkdownComposer editor={editor} text={text} source={source} listId={activeOptionId ? listId : undefined}
            activeOptionId={activeOptionId} onChange={updateText} onSelection={trackSelection}
            onFocus={setFocused} onComposition={setComposing} onKeyDown={handleKey} onSubmit={() => { void submit(); }} />
        </Suspense>
        {expanded && <div className="mh-mentions" style={{ left: mentionLeft }}>
          {optionCount > 0 && <div role="listbox" id={listId} aria-label="角色与文件">
            {matches.map((role, position) => <button type="button" role="option" key={role.id} id={`${listId}-${position}`}
              aria-selected={position === highlight} className="mh-mention-option" data-role-tone={roleTone(role)}
              onMouseDown={(event) => event.preventDefault()} onClick={() => selectRole(role)}>
              <RoleAvatar role={role} size="sm" />
              <span><strong>@{role.handle}</strong><small>{role.displayName}</small></span>
            </button>)}
            {fileOptions.files.map((file, offset) => {
              const position = matches.length + offset;
              return <button type="button" role="option" key={`${file.source}:${file.project ?? ""}:${file.path}`} id={`${listId}-${position}`}
                aria-selected={position === highlight} className="mh-mention-option"
                onMouseDown={(event) => event.preventDefault()} onClick={() => selectFile(file)}>
                <span className="mh-file-suggestion-icon"><FileCode2 size={16} aria-hidden="true" /></span>
                <span><strong className="mh-file-suggestion-path" title={file.path}>{file.path}</strong>
                  <small>{fileSourceLabel(file.source)} · {projectRefLabel(file.project)}</small></span>
              </button>;
            })}
          </div>}
          {!query && <p className="mh-file-suggestion-status" role="status">输入文件名或相对路径以搜索</p>}
          {fileOptions.loading && <p className="mh-file-suggestion-status" role="status">正在搜索文件…</p>}
          {fileOptions.error && <p className="mh-file-suggestion-status" role="status">文件搜索失败：{fileOptions.error}</p>}
          {query && !fileOptions.loading && !fileOptions.error && !fileOptions.files.length &&
            <p className="mh-file-suggestion-status" role="status">没有匹配的文件</p>}
          {fileOptions.truncated && <p className="mh-file-suggestion-status" role="status">输入更具体的路径以缩小结果</p>}
        </div>}
      </div>
      <DraftMedia images={images} references={references} warning={[error, media.warning].filter(Boolean).join("\n")}
        onRemoveImage={media.removeImage} onRemoveReference={media.removeReference} />
      <div className="mh-composer-bar">
        <div className="mh-composer-address">
          <span className="mh-composer-route" role="status" aria-label="消息接收方" title={routeLabel}>
            <ArrowRight size={13} aria-hidden="true" /><span>{routeLabel}</span>
          </span>
          {assignment ? <small>由 Astra 调度</small> : approval ? <small>{destination ? `${destination.newBranch ? destination.branch + " → " + destination.newBranch : destination.branch} · ${destination.head.slice(0, 8)}` : "请选择执行分支"}</small>
            : explicitRecipient ? <small>正文点名优先</small>
            : !reviewTaskHead && <div className="mh-composer-recipients" role="group" aria-label="选择下一条消息的接收方">
              {team && route.kind !== "neon" && (team.neonRoleId || recipient?.id !== team.astraRoleId) &&
                <button type="button" disabled={sending || !!phase || composing} onClick={() => selectRecipient()}>切回团队</button>}
              {leads.map(role => route.kind === "direct" && role.id === route.roleId ? null :
                <button type="button" key={role.id} disabled={sending || !!phase || composing}
                  title={`与 ${role.displayName} 直聊`} aria-label={`${role.id === room.conversationRoleId ? "切回" : "发给"} @${role.handle}`}
                  onClick={() => selectRecipient(role.id)}>@{role.handle}</button>)}
              {others.length > 0 && <select aria-label="其他直聊角色" value="" disabled={sending || !!phase || composing}
                onChange={event => selectRecipient(event.target.value)}>
                <option value="" disabled>{leads.length ? "其他角色" : "选择角色"}</option>
                {others.map(role => <option key={role.id} value={role.id}>@{role.handle}</option>)}
              </select>}
            </div>}
          {model && recipient && !assignment && !approval && !reviewTaskHead && onModel && <button type="button" className="mh-recipient-model"
            aria-label={`设置 @${recipient.handle} 的房间模型`} title={`房间配置 · ${model}`} onClick={() => onModel(recipient.id)}>
            <span>{model}</span><ChevronDown size={13} />
          </button>}
        </div>
        <div className="mh-composer-controls">
          <AddImagesButton onAdd={media.addImages} />
          <button type="button" className="icon-button" onClick={() => insertAtCaret("@")}
            aria-label={roles.length ? "点名角色" : "引用文件"} title="点名角色或查找文件">
            <AtSign size={16} aria-hidden="true" />
          </button>
          <button type="button" className="icon-button mh-source-toggle" aria-pressed={source} disabled={composing}
            onClick={() => { setSource(!source); editor.current?.focus(); }}
            aria-label={source ? "返回 Markdown 排版" : "Markdown 源码"} title={source ? "返回 Markdown 排版" : "Markdown 源码"}>
            <Code2 size={16} aria-hidden="true" />
          </button>
          <div className="mh-composer-actions">
            {canSupplement && <button type="button" className="button" disabled={sendDisabled} aria-label="补充给任务"
              title="把补充信息交给当前主任务，正在运行的工作继续" onClick={() => { void submit("supplement"); }}>
              补充给任务<small>不中断执行</small>
            </button>}
            {canSteer && <button type="button" className="button mh-steer" aria-label="立即纠偏" title="中断当前执行并按新要求调整，保留已有产出"
              disabled={sendDisabled} onClick={() => { void submit("steer"); }}>
              立即纠偏<small>中断后调整</small>
            </button>}
            {showPlanLink && plan?.proposal && !approval && <button type="button" className="button"
              onClick={onShowPlan}>查看方案</button>}
            {workTarget && !assignment && !plan?.proposal && (!org || org.phase === "done") && <button type="button" className="button"
              title="从当前工作区发起工程委托，Astra 可派发子任务并组织验收"
              disabled={sendDisabled || !canStartWork} onClick={() => { void submit("work"); }}>
              交给 Astra 执行
            </button>}
            <button type="submit" className="button primary mh-send" disabled={sendDisabled || !!(waitingForPlan && plan?.loading)}
              aria-keyshortcuts="Control+Enter Meta+Enter" title="⌘ / Ctrl + Enter 发送">
              {encoding ? "读取图片中" : sending || phase ? "发送中" : waitingForPlan ? plan?.loading ? "核对中" : "核对方案" : approval ? destination ? "执行" : "选择目标" : queueSend ? "排在当前轮后" : <span className="mh-send-label">{assignment ? "派工" : "发送"}</span>} <ArrowUp size={17} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </form>
  </div>;
}
