import type { AgentToolActivity, TurnActivity, TurnTiming } from "@myharness/shared";
import {
  AtSign, ArrowDown, ArrowRight, ArrowUp, BookOpen, Check, ChevronDown, ChevronUp, CircleAlert, Code2, Copy, FileCode2,
  GitCommitHorizontal, ListChecks, MessageSquare, PanelRight, RotateCcw, ShieldX, Square, Terminal, X,
} from "lucide-react";
import {
  lazy, memo, Suspense, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type FormEvent, type ReactNode, type Ref, type UIEvent,
} from "react";
import type { EditorView } from "@codemirror/view";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  conversationApproval, decisionTextLimit, dialogueText, explicitWorktree, findRoleMentions, hasExplicitRecipient, maskRoleMentionCode, normalizeRoleHandle, resolveMessageRoutePreview, roleHandlePattern,
  type CommandSpec, type DecisionCard, type DecisionInput, type EmptyFailure, type MemoryUndonePayload, type MemoryUpdatedPayload, type MessageMedia,
  type OrganizationState, type RoleProfile, type RoomFileReference,
} from "@myharness/shared";
import { ActivityRail, LiveElapsed, ThoughtStep, ToolSteps } from "./ActivityRail.js";
import { RoleAvatar, roleTone } from "./Avatar.js";
import { CodeBlock } from "./CodeBlock.js";
import { errorText } from "./api.js";

import { MarkdownLink } from "./MarkdownLink.js";
import { MemorySourceBadges, memorySources } from "./MemorySourceBadges.js";
import { MemoryWriteNotice } from "./MemoryWriteNotice.js";
import { AddImagesButton, DraftMedia, StoredMessageMedia, encodeDraftImages, fileSourceLabel, useComposerMedia, useFileSuggestions } from "./MessageMedia.js";
import { defaultOperatorProfile, type OperatorProfile } from "./preferences.js";
import { RoomNavigator } from "./RoomNavigator.js";
import { roomDraft } from "./room-drafts.js";
import type { ProposalView } from "./use-proposal.js";
import type { ConfigOption, LiveTurn, MemoryHit, MessageDraft, RoomDetail, RoomEvent } from "./types.js";
import { timelineEntryId, useTimelineWindow, type TimelineEntry } from "./use-timeline-window.js";
import "./chat.css";

const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const visibleEvents = new Set<RoomEvent["kind"]>([
  "human_message", "agent_message", "test_result", "commit_created", "technical_result", "work_proposed", "work_audit", "acp_setup_retry", "decision_requested", "briefing",
  "restart_detected", "previous_processes_detached", "quota_exhausted", "paused", "stopped",
  "tool_denied", "attachment_notice", "worktree_missing", "memory.updated", "agent_silent",
]);
const markdownPlugins = [remarkGfm];

const markdownComponents: Components = {
  a: MarkdownLink,
  img: ({ alt }) => <span>{alt}</span>,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
};

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName: string; hProperties: Record<string, string> };
}

const literalMarkdown = new Set(["code", "inlineCode", "link", "linkReference", "image", "imageReference", "definition", "html"]);

function remarkRoleMentions(roles: ReadonlyMap<string, RoleProfile>) {
  function highlight(node: MarkdownNode): void {
    if (!node.children || literalMarkdown.has(node.type)) return;
    node.children = node.children.flatMap((child) => {
      const text = child.type === "text" ? child.value : undefined;
      if (!text) { highlight(child); return [child]; }
      let cursor = 0;
      const parts: MarkdownNode[] = [];
      for (const { handle, start, end } of findRoleMentions(text)) {
        const role = roles.get(handle);
        if (!role) continue;
        if (start > cursor) parts.push({ type: "text", value: text.slice(cursor, start) });
        parts.push({ type: "text", value: text.slice(start, end), data: {
          hName: "span", hProperties: { className: "mh-inline-mention", "data-role-tone": roleTone(role) },
        } });
        cursor = end;
      }
      if (!parts.length) return [child];
      if (cursor < text.length) parts.push({ type: "text", value: text.slice(cursor) });
      return parts;
    });
  }
  return highlight;
}

export const MessageMarkdown = memo(function MessageMarkdown({ text, roles }: { text: string; roles?: ReadonlyMap<string, RoleProfile> }) {
  return <div className="mh-message-markdown">
    <Markdown skipHtml remarkPlugins={roles ? [remarkGfm, [remarkRoleMentions, roles]] : markdownPlugins}
      components={markdownComponents}>{text}</Markdown>
  </div>;
});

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

function collapseSummary(text?: string, fallback = "已收起消息"): string {
  const line = text?.split(/\r?\n/u).map((part) => part.replace(/^[#>*\-\s`]+/u, "").trim()).find(Boolean);
  if (!line) return fallback;
  return line.length > 96 ? `${line.slice(0, 96).trimEnd()}…` : line;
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
    {live && <span className="mh-live-tag"><i aria-hidden="true" />{turnLabel(live)} · <LiveElapsed startedAt={at} /></span>}
    <Timestamp at={at} />
    {children}
  </div>;
}

export type ChatDisplay = "briefing" | "timeline" | "full";

function AgentBody({ text, activity, display, roles, live, startedAt, durationMs }: {
  text?: string; activity?: TurnActivity; display: ChatDisplay; roles: ReadonlyMap<string, RoleProfile>;
  live?: boolean; startedAt?: number; durationMs?: number;
}) {
  if (display === "briefing") return text && <MessageMarkdown text={text} roles={roles} />;
  const blocks = activity?.blocks;
  const expanded = display === "full";
  const rail = <ActivityRail activity={activity} live={live} startedAt={startedAt} durationMs={durationMs}
    summaryOnly={!!blocks?.length} expanded={expanded} />;
  if (!blocks?.length) return <>{text && <MessageMarkdown text={text} roles={roles} />}{rail}</>;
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
      steps.push(<MessageMarkdown key={i} text={block.text} roles={roles} />);
    }
  }
  return <>{hasActivity || live ? <>{rail}{steps}</> : <>{steps}{rail}</>}</>;
}

const LiveMessage = memo(function LiveMessage({ turn, role, rolesByHandle, display, stopping, onStop, collapseAllSignal }: {
  turn: LiveTurn; role?: RoleProfile; display: ChatDisplay; rolesByHandle: ReadonlyMap<string, RoleProfile>; stopping: boolean; onStop: (turnId: string) => void;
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
      <MessageHeading role={role} at={turn.startedAt} options={display === "briefing" ? undefined : turn.configOptions} live={turn}>
        <CopyMarkdown text={turn.text} />
        <CollapseToggle collapsed={collapsed} onToggle={() => setCollapsed((value) => !value)} />
        <button className="mh-turn-stop" type="button" aria-label={role ? `停止 @${role.handle}` : "停止回合"}
          title="仅停止此回合" disabled={stopping} onClick={() => onStop(turn.turnId)}>
          <Square size={11} aria-hidden="true" /> {stopping ? "停止中" : "停止"}
        </button>
      </MessageHeading>
      {!turn.phase && (collapsed
        ? <button type="button" className="mh-message-collapsed" onClick={() => setCollapsed(false)}>
          {collapseSummary(turn.text, "正在回复（点击展开）")}
        </button>
        : <AgentBody text={turn.text} activity={turn} display={display} roles={rolesByHandle} live startedAt={turn.startedAt} />)}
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

type RetryTurn = (turnId: string) => void;

function FailedReply({ failure, turnId, onRetry, busy, recovered }: { failure: EmptyFailure; turnId?: string; onRetry?: RetryTurn; busy?: boolean; recovered?: boolean }) {
  return <div className="mh-failed-reply">
    <strong><CircleAlert size={14} aria-hidden="true" />{failure.reason === "tool_denied" ? "工具被拒绝，角色未给出回复" : "工具运行失败，角色未给出回复"}</strong>
    {recovered && <p>已请角色用现有资料补答，仍未收到完整回复。</p>}
    {failure.deniedTools.length > 0 && <ul>
      {failure.deniedTools.map(({ label }, index) => <li key={`${label}:${index}`}>
        <code>{label}</code>
      </li>)}
    </ul>}
    {turnId && onRetry && <button type="button" className="button secondary" disabled={busy} onClick={() => onRetry(turnId)}>
      <RotateCcw size={13} aria-hidden="true" />重试
    </button>}
  </div>;
}

function ChatMessage({ event, role, recipient, rolesByHandle, display, operator, focused, onOpenSource, retryableTurnIds, onRetry, retryBusy, folds, collapseAllSignal }: {
  event: RoomEvent;
  role?: RoleProfile;
  recipient?: RoleProfile;
  rolesByHandle: ReadonlyMap<string, RoleProfile>;
  display: ChatDisplay;
  operator: OperatorProfile;
  focused: boolean;
  onOpenSource: (hit: MemoryHit) => void;
  retryableTurnIds?: string[];
  onRetry: RetryTurn;
  retryBusy: boolean;
  folds: MessageFolds;
  collapseAllSignal?: CollapseAllSignal;
}) {
  const human = event.kind === "human_message";
  const [collapsed, setCollapsed] = useMessageFold(folds, event.id, human ? undefined : collapseAllSignal);
  const payload = event.payload as (MessageMedia & {
    mode?: string;
    timing?: TurnTiming;
    configOptions?: ConfigOption[]; stopReason?: string; activity?: TurnActivity; emptyFailure?: EmptyFailure; turnId?: string; durationMs?: number; toolRecovery?: unknown;
  }) | undefined;
  const body = event.contentText;
  const sources = memorySources(event);
  const reason = payload?.stopReason;
  const incomplete = !!reason && reason !== "end_turn";
  const hasMedia = human && (!!payload?.attachments?.length || !!payload?.fileReferences?.length);
  if (!body && !hasMedia && !payload?.emptyFailure && !payload?.activity?.thought && !payload?.activity?.tool?.length && !payload?.activity?.toolActivity?.length && !sources.length && !focused && !incomplete) return null;
  const author = human ? undefined : role ?? { handle: event.actorId, displayName: "角色" };
  const operatorRole = { handle: "operator", displayName: operator.name, avatar: operator.avatar };
  const turnId = payload?.turnId;
  const folded = collapsed && !focused;
  return <article id={`event-${event.id}`} tabIndex={-1} data-memory-target={focused || undefined} data-kind={event.kind}
    data-role-tone={author ? roleTone(author) : undefined} data-operator={human || undefined} data-collapsed={folded || undefined}
    className={`mh-message mh-message--${human ? "human" : "agent"}`}>
    <RoleAvatar role={human ? operatorRole : author} />
    <div className="mh-message-content">
      <MessageHeading role={role} human={human} humanName={operator.name} at={event.createdAt} options={display === "briefing" ? undefined : payload?.configOptions}>
        {recipient && !hasExplicitRecipient(body ?? "") && <span className="mh-handle" data-role-tone={roleTone(recipient)}>→ @{recipient.handle}</span>}
        {human && payload?.mode === "supplement" && <span className="mh-model-tag">已补充给主任务</span>}
        {human && payload?.mode === "steer" && <span className="mh-model-tag">已纠偏</span>}
        <CopyMarkdown text={body} />
        <CollapseToggle collapsed={folded} onToggle={() => setCollapsed((value) => !value)} />
      </MessageHeading>
      {folded ? <button type="button" className="mh-message-collapsed" onClick={() => setCollapsed(false)}>
        {collapseSummary(body, hasMedia ? "包含附件或文件引用" : payload?.emptyFailure ? "回复失败（点击展开）" : "已收起消息")}
      </button> : <>
        {human ? (body && <div className="mh-human-text"><MentionText text={body} roles={rolesByHandle} /></div>)
          : <AgentBody text={body} activity={payload?.activity} display={display} roles={rolesByHandle} durationMs={payload?.durationMs} />}
        {hasMedia && <StoredMessageMedia roomId={event.roomId} attachments={payload?.attachments ?? []} references={payload?.fileReferences ?? []} />}
        {payload?.emptyFailure && <FailedReply failure={payload.emptyFailure} turnId={turnId} busy={retryBusy} recovered={!!payload.toolRecovery}
          onRetry={turnId && retryableTurnIds?.includes(turnId) ? onRetry : undefined} />}
        <MemorySourceBadges hits={sources} onOpen={onOpenSource} />
        {display !== "briefing" && payload?.timing && <ResponseTiming timing={payload.timing} />}
        {!human && !payload?.emptyFailure && incomplete && <div className="mh-message-actions">
          <span className="mh-message-note mh-incomplete" title={reason}><CircleAlert size={13} aria-hidden="true" /> {stopLabels[reason] ?? "回复未完成"}</span>
        </div>}
      </>}
    </div>
  </article>;
}

function CommandEvidence({ event, focused }: { event: RoomEvent; focused: boolean }) {
  const evidence = event.payload as {
    code?: number | null; command?: CommandSpec; output?: string; signal?: string; timedOut?: boolean; truncated?: boolean;
  } | undefined;
  const argv = evidence?.command && [evidence.command.command, ...evidence.command.args];
  const result = evidence?.timedOut ? "超时" : typeof evidence?.code === "number" ? `退出码 ${evidence.code}` : evidence?.signal;
  return <EvidenceCard event={event} focused={focused} Icon={Terminal} title="测试结果" result={result}
    tone={evidence?.code === 0 ? "good" : result ? "warn" : undefined}>
    {argv && <code className="mh-command" title={JSON.stringify(argv)}>{argv.map((arg) => /\s|^$/.test(arg) ? JSON.stringify(arg) : arg).join(" ")}</code>}
    {evidence?.output && <details className="mh-stream-detail mh-command-output" open={focused || undefined}>
      <summary><ChevronDown size={13} aria-hidden="true" /> 命令输出{evidence.truncated ? "（已截断）" : ""}</summary>
      <pre>{evidence.output}</pre>
    </details>}
  </EvidenceCard>;
}

function EvidenceCard({ event, focused, Icon, title, result, tone, folded, controls, children }: {
  event: RoomEvent;
  focused: boolean;
  Icon: typeof Terminal;
  title: string;
  result?: string;
  tone?: "good" | "warn";
  folded?: boolean;
  controls?: ReactNode;
  children?: ReactNode;
}) {
  return <article id={`event-${event.id}`} tabIndex={-1} data-memory-target={focused || undefined}
    data-collapsed={folded || undefined} className={`mh-evidence${tone ? ` mh-evidence--${tone}` : ""}`}>
    <div className="mh-evidence-header">
      <Icon size={15} aria-hidden="true" />
      <strong>{title}</strong>
      {result && <span className="mh-evidence-result">{result}</span>}
      <Timestamp at={event.createdAt} />
      {controls}
    </div>
    {children}
  </article>;
}

function BriefingCard({ event, focused, omitSummary, roles, folds, collapseAllSignal }: {
  event: RoomEvent;
  focused: boolean;
  omitSummary?: boolean;
  roles: ReadonlyMap<string, RoleProfile>;
  folds: MessageFolds;
  collapseAllSignal?: CollapseAllSignal;
}) {
  const brief = event.payload as NonNullable<OrganizationState["briefing"]>;
  const authorId = (event.payload as { authorRoleId?: string }).authorRoleId;
  const author = authorId && [...roles.values()].find(role => role.id === authorId);
  const title = omitSummary ? "交付验证与改动" : author ? author.displayName + " 的简报" : "任务简报";
  const preview = omitSummary ? `${brief.files.length} 个改动文件` : brief.summary;
  const [collapsed, setCollapsed] = useMessageFold(folds, event.id, collapseAllSignal);
  const folded = collapsed && !focused;
  return <EvidenceCard event={event} focused={focused} Icon={ListChecks} title={title} tone="good" folded={folded}
    controls={<>
      {brief.summary && <CopyMarkdown text={brief.summary} />}
      <CollapseToggle collapsed={folded} onToggle={() => setCollapsed((value) => !value)} />
    </>}>
    {folded
      ? <button type="button" className="mh-message-collapsed" onClick={() => setCollapsed(false)}>
        {collapseSummary(preview, `${title}（点击展开）`)}
      </button>
      : <>
        {!omitSummary && <MessageMarkdown text={brief.summary} roles={roles} />}
        {(brief.verification || brief.files.length > 0) && <details className="mh-stream-detail mh-command-output" open={omitSummary || undefined}>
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
          {card.kind === "revision_limit" ? "提交自定义答复给 Neon 复审" : "提交自定义答复"}
        </button>}
      </div>
    </form>
    {answer?.text && <div>
      <strong>{answer.optionId ? "补充说明" : "自定义答复"}</strong>
      <p>{answer.text}</p>
    </div>}
  </article>;
}

function ProcessCapsule({ label, live, nodeId, onOpenStage, expanded, onToggle, children }: {
  label: string; live?: boolean; nodeId?: string; onOpenStage?: OpenStage; children?: ReactNode;
  expanded?: boolean; onToggle?: () => void;
}) {
  const content = <><i aria-hidden="true" /><span title={label}>{label}</span></>;
  return <div className="mh-process" data-live={live || undefined}>
    {onOpenStage
      ? <button type="button" className="mh-process-link" onClick={() => onOpenStage(nodeId)}>
        {content}<PanelRight size={13} aria-hidden="true" /><span className="mh-process-action">查看舞台</span>
      </button>
      : onToggle
      ? <button type="button" className="mh-process-link" aria-expanded={expanded} onClick={onToggle}>
        {content}<ChevronDown size={13} aria-hidden="true" /><span className="mh-process-action">查看记录</span>
      </button>
      : <span className="mh-process-link">{content}</span>}
    {children}
  </div>;
}

const TimelineEvent = memo(function TimelineEvent({ event, roles, rolesByHandle, display, operator, currentBranch, focused, onOpenSource, retryableTurnIds, onRetry, retryBusy, undoneMemory, decision, omitBriefingSummary, folds, collapseAllSignal }: {
  event: RoomEvent;
  roles: Map<string, RoleProfile>;
  rolesByHandle: ReadonlyMap<string, RoleProfile>;
  display: ChatDisplay;
  operator: OperatorProfile;
  currentBranch?: string;
  focused: boolean;
  onOpenSource: (hit: MemoryHit) => void;
  retryableTurnIds?: string[];
  onRetry: RetryTurn;
  retryBusy: boolean;
  undoneMemory: boolean;
  decision?: Pick<Parameters<typeof DecisionNotice>[0], "active" | "answer" | "disabled" | "onDecide">;
  omitBriefingSummary?: boolean;
  folds: MessageFolds;
  collapseAllSignal?: CollapseAllSignal;
}) {
  const role = roles.get(event.actorId);
  switch (event.kind) {
    case "memory.updated":
      return <MemoryWriteNotice event={event} actor={role?.handle} payload={event.payload as MemoryUpdatedPayload}
        undone={undoneMemory} focused={focused} />;
    case "human_message":
    case "agent_message":
      return <ChatMessage event={event} role={role} rolesByHandle={rolesByHandle} display={display} operator={operator} focused={focused}
        recipient={event.kind === "human_message" ? roles.get((event.payload as { recipientRoleId?: string })?.recipientRoleId ?? "") : undefined}
        onOpenSource={onOpenSource} retryableTurnIds={retryableTurnIds} onRetry={onRetry} retryBusy={retryBusy}
        folds={folds} collapseAllSignal={collapseAllSignal} />;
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
    case "work_audit": {
      const audit = event.payload as import("@myharness/shared").EngineeringAudit;
      return <EvidenceCard event={event} focused={focused} Icon={ListChecks} title="独立审查"
        result={audit.verdict === "pass" ? "通过" : "需修订"} tone={audit.verdict === "pass" ? "good" : "warn"}>
        <MessageMarkdown text={audit.summary} roles={rolesByHandle} />
        {audit.findings.map((finding, index) => <p key={index}>{finding}</p>)}
        {Object.values(audit.coverage).map((item, index) => <p key={index}>{item.status === "unverified" && "未验证 · "}{item.detail}</p>)}
      </EvidenceCard>;
    }
    case "technical_result": {
      const result = event.payload as import("@myharness/shared").EngineeringResult;
      const title = { change: "改动已验收", diagnosis: "诊断结论", poc: "实验结论" }[result.kind];
      return <EvidenceCard event={event} focused={focused} Icon={ListChecks} title={title} tone="good"
        controls={<CopyMarkdown text={result.summary} />}>
        <MessageMarkdown text={result.summary} roles={rolesByHandle} />
        {result.experiment && <dl className="mh-experiment">
          <dt>预期</dt><dd>{result.experiment.expectation}</dd>
          <dt>实测</dt><dd>{result.experiment.observation}</dd>
          <dt>范围</dt><dd>{result.experiment.scope}</dd>
        </dl>}
        {result.limitations.map((item,i) => <p className="mh-result-limit" key={i}>未验证 · {item}</p>)}
        <div className="mh-result-links">{result.evidenceEventIds.map((id,i) => {
          const label = result.kind === "change" && i < 2 ? (i === 0 ? "回归结果" : "审查记录") : "证据 " + (i + 1);
          return <button type="button" key={id} onClick={() => onOpenSource({id,roomId:event.roomId,sourceEventId:id,title:label,snippet:"",createdAt:event.createdAt})}>
            {label}<ArrowRight size={13} /></button>;
        })}</div>
      </EvidenceCard>;
    }
    case "decision_requested":
      return <DecisionNotice card={event.payload as DecisionCard} event={event} focused={focused} {...decision!} />;
    case "briefing":
      return <BriefingCard event={event} focused={focused} omitSummary={omitBriefingSummary} roles={rolesByHandle}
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
  proposalId?: number;
  onShowPlan?(): void;
  room: RoomDetail;
  roles: RoleProfile[];
  display?: ChatDisplay;
  operator?: OperatorProfile;
  focusedSource?: RoomEvent;
  historyTarget?: { roomId: string; id: number };
  onOpenSource: (hit: MemoryHit) => void;
  onStopTurn: (turnId: string) => void;
  stoppingTurnIds?: ReadonlySet<string>;
  onRetry: RetryTurn;
  retryBusy: boolean;
  onLoadHistory?(until?: number, signal?: AbortSignal): Promise<boolean>;
  onDecide?: Decide;
  onOpenStage?: OpenStage;
  collapseAllSignal?: CollapseAllSignal;
}

export function ChatTimeline(props: ChatTimelineProps) {
  return <RoomTimeline key={props.room.id} {...props} />;
}

type ProcessPayload = {
  nodeId?: string; instanceId?: string; requestEventId?: number; cardId?: string; stopReason?: string; sideDiscussion?: boolean;
  emptyFailure?: EmptyFailure; code?: number; timedOut?: boolean; signal?: string;
};

function RoomTimeline({ room, roles, proposalId, onShowPlan, display = "briefing", operator = defaultOperatorProfile, focusedSource, historyTarget,
  onOpenSource, onStopTurn, stoppingTurnIds, onRetry, retryBusy, onLoadHistory, onDecide, onOpenStage, collapseAllSignal }: ChatTimelineProps) {
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<{ message: string; until?: number }>();
  const [expandedProcesses, setExpandedProcesses] = useState<ReadonlySet<number>>(() => new Set());
  const historyRequest = useRef<AbortController | undefined>(undefined);
  const autoHistory = useRef<number | undefined>(undefined);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [folds] = useState<MessageFolds>(() => new Map());
  const firstEventId = room.events[0]?.id;
  const source = focusedSource?.roomId === room.id ? focusedSource : undefined;
  const stageTarget = historyTarget?.roomId === room.id ? historyTarget : undefined;
  const external = stageTarget ?? source;
  const [localNavigation, setLocalNavigation] = useState<{ id?: number; external: typeof external }>();
  const navigation = (localNavigation?.external === external ? localNavigation : undefined) ?? stageTarget;
  const destinationId = navigation ? navigation.id : source?.id;
  const target = useMemo(() => destinationId === undefined ? undefined :
    room.events.find(({ id }) => id === destinationId) ??
    (!navigation && (!room.hasMoreEvents || firstEventId === undefined || destinationId >= firstEventId ||
      historyError?.until === destinationId) ? source : undefined),
  [room.events, destinationId, navigation, room.hasMoreEvents, firstEventId, historyError?.until, source]);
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

  const { events, undoneMemory, answers, activeCardEvent } = useMemo(() => {
    const list: RoomEvent[] = [];
    const reported = new Set<number>();
    const undoneMemory = new Set<number>();
    const answers = new Map<string, DecisionInput>();
    let activeCardEvent: RoomEvent | undefined;
    for (const event of room.events) {
      if (event.kind === "technical_result") reported.add((event.payload as {taskSourceEventId: number}).taskSourceEventId);
      if (event.kind === "briefing" && event.id !== target?.id) {
        const brief = event.payload as { technical?: boolean; taskSourceEventId: number };
        if (brief?.technical && reported.has(brief.taskSourceEventId)) continue;
      }
      if (event.kind === "memory.undone") undoneMemory.add((event.payload as MemoryUndonePayload).eventId);
      if (event.kind === "human_message") {
        const answer = event.payload as DecisionInput | undefined;
        if (answer?.cardId && (answer.optionId || answer.text)) answers.set(answer.cardId, answer);
      }
      if (activeCard && event.kind === "decision_requested" && (event.payload as DecisionCard).id === activeCard.id) {
        activeCardEvent = event;
      } else if (visibleEvents.has(event.kind) || event.id === target?.id) list.push(event);
    }
    if (target && target.id !== activeCardEvent?.id && !list.some(({ id }) => id === target.id)) {
      if (activeCard && target.kind === "decision_requested" && (target.payload as DecisionCard).id === activeCard.id) activeCardEvent = target;
      else {
        list.push(target);
        list.sort((left, right) => left.seq - right.seq);
      }
    }
    return { events: list, undoneMemory, answers, activeCardEvent };
  }, [room.events, target, activeCard]);

  const { entries, omitBriefingIds } = useMemo(() => {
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
    const narrated = new Set<number>();
    const briefs = new Map<number, Set<string>>();
    for (const event of events) {
      if (event.kind !== "briefing") continue;
      const source = (event.payload as {taskSourceEventId?:number})?.taskSourceEventId;
      if (source !== undefined) narrated.add(source);
      const texts = briefs.get(event.mandateEpoch) ?? new Set<string>();
      texts.add((event.payload as OrganizationState["briefing"])?.summary.trim() ?? "");
      briefs.set(event.mandateEpoch, texts);
    }
    let previousProcess: string | undefined;
    for (const event of events) {
      const payload = event.payload as ProcessPayload | undefined;
      const focused = target?.id === event.id;
      if (!focused && (event.kind === "work_audit" || (event.payload as {audience?:string} | undefined)?.audience === "progress")) continue;
      if (!focused && event.kind === "technical_result" && narrated.has((event.payload as {taskSourceEventId:number}).taskSourceEventId)) continue;
      const isAgent = event.kind === "agent_message";
      const role = roleById.get(event.actorId);
      const neon = event.actorId === team?.neonRoleId || role?.handle === "neon";
      const astra = event.actorId === team?.astraRoleId || role?.handle === "astra";
      const direct = payload?.sideDiscussion || !payload?.instanceId && payload?.requestEventId !== undefined && directRequests.has(payload.requestEventId);
      const agentError = payload?.emptyFailure || payload?.stopReason && payload.stopReason !== "end_turn";
      const brief = isAgent && neon && !direct && !agentError ? briefs.get(event.mandateEpoch) : undefined;
      if (!focused && (event.kind === "human_message" && payload?.cardId ||
        brief?.has((event.contentText ?? "").trim()))) continue;
      const verification = event.kind === "commit_created" ||
        event.kind === "test_result" && !payload?.timedOut && !payload?.signal && !payload?.code;
      const process = verification ? `${event.mandateEpoch}:delivery`
        : isAgent && !direct && !agentError && (payload?.instanceId || brief || astra && payload?.requestEventId !== undefined)
          ? `${event.mandateEpoch}:${payload?.instanceId ?? event.actorId}`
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
  }, [display, events, roleById, team, target]);

  const timeline = useTimelineWindow(room.id, display, entries, target, navigation);
  const destination = navigation ? navigation.id : destinationId ?? timeline.restoreEventId;
  const until = onLoadHistory && room.hasMoreEvents && destination !== undefined &&
    firstEventId !== undefined && destination < firstEventId ? destination : undefined;
  async function readMore(to?: number) {
    if (!onLoadHistory || !room.hasMoreEvents || historyRequest.current) return;
    const request = new AbortController();
    historyRequest.current = request;
    if (to === undefined) timeline.holdPosition();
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
    if (timeline.trackScroll(currentTarget) && currentTarget.scrollTop < 72 && !historyError && until === undefined) void readMore();
  }

  const disabled = submitting || retryBusy || !!room.hasActiveJob || !onDecide;
  const decisionProps = useCallback((cardId: string) => {
    return {
      active: activeCard?.id === cardId,
      answer: answers.get(cardId) ?? (accepted?.cardId === cardId ? accepted : undefined),
      disabled,
      onDecide: choose,
    };
  }, [activeCard?.id, accepted, answers, disabled, choose]);
  const { start, end } = timeline.range;
  const { retryableTurnIds } = room;
  const toggleProcess = useCallback((id: number) => setExpandedProcesses((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  }), []);
  const historyRows = useMemo(() => entries.slice(start, end).map((entry) => {
    const id = timelineEntryId(entry);
    const renderEvent = (event: RoomEvent, mode = display) =>
      <TimelineEvent key={event.id} event={event} roles={roleById} rolesByHandle={roleByHandle} display={mode}
        operator={operator} focused={event.id === target?.id}
        currentBranch={event.kind === "commit_created" && event.contentText === finalCommitSha ? taskBranch : undefined}
        onOpenSource={onOpenSource} retryableTurnIds={retryableTurnIds} onRetry={onRetry} retryBusy={retryBusy}
        undoneMemory={undoneMemory.has(event.id)}
        decision={event.kind === "decision_requested" ? decisionProps((event.payload as DecisionCard).id) : undefined}
        omitBriefingSummary={omitBriefingIds.has(event.id)} folds={folds} collapseAllSignal={collapseAllSignal} />;
    if (Array.isArray(entry)) {
      const agent = entry[0]!.kind === "agent_message" ? entry[0] : undefined;
      const label = agent ? `@${roleById.get(agent.actorId)?.handle ?? agent.actorId}` : "验证与交付";
      const last = entry.at(-1)!;
      const payload = last.payload as ProcessPayload | undefined;
      const currentTask = payload?.requestEventId !== undefined ? payload.requestEventId === taskSourceEventId : last.mandateEpoch === mandateEpoch;
      const nodeId = payload?.nodeId ?? payload?.instanceId;
      const node = currentTask ? organization?.nodes.find(({ id, tier, roleId }) => nodeId
        ? id === nodeId : tier !== "subagent" && roleId === last.actorId) : undefined;
      const stage = node || currentTask && !agent && organization ? onOpenStage : undefined;
      const expanded = expandedProcesses.has(id);
      return <div key={id} data-timeline-row={id} className="mh-timeline-row">
        <ProcessCapsule label={`${label} · ${entry.length} 条执行记录`}
          onOpenStage={stage} nodeId={node?.id} expanded={expanded} onToggle={stage ? undefined : () => toggleProcess(id)} />
        {expanded && <div className="mh-process-history">{entry.map((event) => renderEvent(event, "timeline"))}</div>}
      </div>;
    }
    return <div key={id} data-timeline-row={id} className="mh-timeline-row">
      {renderEvent(entry)}
      {id === proposalId && onShowPlan && <button type="button" className="mh-review-plan" onClick={onShowPlan}>
        <ListChecks size={15} /> 核对方案 #{entry.seq} 和执行目标 <ArrowRight size={14} />
      </button>}
    </div>;
  }), [entries, start, end, roleById, roleByHandle, organization, mandateEpoch, taskSourceEventId, onOpenStage,
    display, operator, target?.id, finalCommitSha, taskBranch, onOpenSource, retryableTurnIds, onRetry, retryBusy,
    undoneMemory, decisionProps, omitBriefingIds, folds, collapseAllSignal, expandedProcesses, toggleProcess, proposalId, onShowPlan]);
  const historyBusy = loadingHistory || until !== undefined && autoHistory.current !== until;
  return <section className="mh-timeline" aria-label="房间消息" data-display={display}>
    <div className="mh-timeline-scroll" ref={timeline.view} onScroll={trackScroll} tabIndex={0}>
      <div className="mh-timeline-content" ref={timeline.content}>
        {room.hasMoreEvents && onLoadHistory && <div className="mh-history-start">
          <button type="button" className="button secondary" disabled={historyBusy} onClick={() => { void readMore(until); }}>
            {historyBusy ? "正在加载历史…" : "加载更早消息"}
          </button>
          {historyError && <p role="alert">{historyError.message}</p>}
        </div>}
        {entries.length === 0 && !activeCard && room.liveTurns.length === 0 && <div className="mh-chat-empty">
          <span><MessageSquare size={22} aria-hidden="true" /></span>
          <strong>{partner ? "和 " + partner.displayName + " 聊聊这件事" : "发一条消息开始协作"}</strong>
          <p>{partner ? "把你知道的情况和想解决的问题发过来。可以先讨论，再决定是否执行。" : "点名一个角色开始对话，或在团队配置里选定负责人。"}</p>
          <div className="mh-chat-empty-hints">
            <span><kbd>@</kbd> 点名角色</span>
            <span><kbd>Enter</kbd> 发送</span>
            <span><kbd>Shift</kbd> + <kbd>Enter</kbd> 换行</span>
          </div>
        </div>}
        <div className="mh-timeline-history" ref={timeline.history}>
          {timeline.before > 0 && <div style={{ height: timeline.before }} aria-hidden="true" />}
          {historyRows}
          {timeline.after > 0 && <div style={{ height: timeline.after }} aria-hidden="true" />}
        </div>
        {activeCard && <DecisionNotice key={activeCard.id} card={activeCard} event={activeCardEvent}
          focused={!!activeCardEvent && activeCardEvent.id === target?.id} {...decisionProps(activeCard.id)} />}
        {room.liveTurns.map((turn) => {
          const role = roleById.get(turn.roleId);
          const stopping = stoppingTurnIds?.has(turn.turnId) ?? false;
          const onStop = () => onStopTurn(turn.turnId);
          const node = turn.nodeId ? organization?.nodes.find(({ id }) => id === turn.nodeId) : undefined;
          if (display === "briefing" && turn.nodeId && node?.tier !== "neon") {
            return <ProcessCapsule key={turn.turnId} label={`@${role?.handle ?? turn.roleId} · ${turn.phase ? preparing[turn.phase] : node ? "执行中" : "独立调查中"}`} live
              onOpenStage={node ? onOpenStage : onShowPlan} nodeId={node?.id}>
              <button type="button" className="icon-button" disabled={stopping} onClick={onStop}
                aria-label={role ? `停止 @${role.handle}` : "停止回合"} title="仅停止此回合"><Square size={11} /></button>
            </ProcessCapsule>;
          }
          return <LiveMessage key={turn.turnId} turn={turn} role={role} rolesByHandle={roleByHandle} display={display}
            stopping={stopping} onStop={onStopTurn} collapseAllSignal={collapseAllSignal} />;
        })}
      </div>
    </div>
    <RoomNavigator roomId={room.id} latestEventId={room.events.at(-1)?.id} prefetch={room.hasMoreEvents} readingEventId={timeline.readingEventId}
      onJump={jump} pendingId={navigation && !target ? until : undefined}
      failure={navigation && !target ? historyError?.message : undefined} onRetry={retryHistory} />
    {timeline.showLatest && <button type="button" className="button secondary mh-latest-button" onClick={() => {
      cancelHistory();
      setLocalNavigation({ external });
      timeline.jumpToLatest();
    }}>
      <ArrowDown size={14} aria-hidden="true" /> 滚动到底部
    </button>}
  </section>;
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
  insertReviewDraft(text: string, taskHead?: string): void;
  focus(): void;
}

interface ComposerProps {
  newWork?: boolean;
  onModel?(roleId: string): void;
  plan?: ProposalView;
  onShowPlan?(): void;
  showPlanLink?: boolean;
  room: RoomDetail;
  roles: RoleProfile[];
  sending: boolean;
  onSend: (draft: MessageDraft) => Promise<void>;
  onCancelQueued?(id?: string): void;
  ref?: Ref<ComposerHandle>;
}

export function Composer(props: ComposerProps) {
  return <RoomComposer key={props.room.id} {...props} />;
}

function RoomComposer({ room, roles, sending, onSend, onCancelQueued, ref, plan, showPlanLink, onShowPlan, onModel, newWork = true }: ComposerProps) {
  const [draftStore] = useState(() => roomDraft(room.id));
  const { content: { text, reviewTaskHead, recipient: draftRecipient, recipientRoleId }, images, references, phase, error } =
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
  const flowVersion = room.messageFlowVersion ?? org?.flowVersion ?? 8;
  const v9 = flowVersion === 9;
  const address = !v9 ? {} : reviewTaskHead || draftRecipient === "team" ? { recipient: "team" as const } : { recipientRoleId };
  const route = v9 || (!composing && hasContent)
    ? resolveMessageRoutePreview({ text: composing ? "" : text, ...address }, roles, room,
      { flowVersion, conversationRoleId: room.conversationRoleId }) : undefined;
  const explicitRecipient = v9 && !composing && hasExplicitRecipient(text);
  const leads = useMemo(() => [team?.astraRoleId, team?.neonRoleId]
    .map(id => roles.find(role => role.id === id)).filter(role => role !== undefined), [roles, team]);
  const others = useMemo(() => roles.filter(role => !leads.includes(role)), [roles, leads]);
  const staleReview = !!reviewTaskHead && reviewTaskHead !== room.taskState.finalCommitSha;
  const soloReview = v9 && !!reviewTaskHead && !!team && !team.neonRoleId && !explicitRecipient;
  const directReview = !!reviewTaskHead && route?.kind === "direct" && !soloReview;
  const invalidRoute = staleReview || directReview || soloReview && !newWork || route?.kind === "invalid";
  const astraRole = v9 ? roles.find(({ id }) => id === team?.astraRoleId) : undefined;
  const workTarget = newWork && astraRole && !reviewTaskHead && route?.kind !== "invalid" &&
    (!(explicitRecipient || recipientRoleId) || route?.roleId === astraRole.id);
  const canStartWork = !!workTarget && (!org || org.phase === "done") &&
    !room.taskState.processCheck && !room.hasActiveJob && room.status === "idle";
  const queueSend = room.hasActiveJob && route?.kind === "neon" && !org?.decision;
  const activeWork = org?.flowVersion === 9 && room.hasActiveJob && org.phase !== "done" && !org.decision &&
    !org.engineering?.publishing && !org.engineering?.result && !reviewTaskHead && hasContent &&
    ["discussing", "coding", "auditing"].includes(room.status);
  const canSupplement = activeWork && (route?.kind === "neon" || route?.kind === "direct" &&
    [team?.neonRoleId, team?.astraRoleId].includes(route.roleId));
  const canSteer = (queueSend || activeWork && route?.kind === "direct" && route.roleId === astraRole?.id) && org && org.phase !== "done" && !reviewTaskHead &&
    !org.engineering?.publishing && !org.engineering?.result &&
    !org.nodes.some(node => node.workerSetup?.status === "running") && room.taskState.setup?.status !== "running" && ["discussing", "coding", "auditing"].includes(room.status);
  const sendDisabled = sending || !!phase || composing || !hasContent || invalidRoute || room.status === "stopping";
  const recipient = route && route.kind !== "invalid" ? roles.find(({ id }) => id === route.roleId) : undefined;
  const model = v9 && recipient && (room.sessions.find(item => item.roleId === recipient.id)?.override?.model ?? recipient.model);
  const approving = !composing && !reviewTaskHead && recipient &&
    (recipient.id === astraRole?.id || recipient.id === team?.neonRoleId) &&
    conversationApproval(dialogueText(text, recipient.handle)) && !explicitWorktree(text);
  const approval = approving ? plan?.proposal : undefined;
  const waitingForPlan = approving && (plan?.loading || !!plan?.error);
  const destination = approval && plan?.selected;
  const routeLabel = approval ? "执行方案 · @" + astraRole?.handle
    : soloReview && recipient ? `修订任务 · @${recipient.handle}`
    : route?.kind === "direct" && recipient ? `直聊 @${recipient.handle}`
    : v9 ? (route?.kind === "neon" && recipient ? `团队 · @${recipient.handle}` : "未选择接收方") : "neon";
  const routePreview = <span className="mh-composer-route" role="status" aria-label="消息接收方" title={routeLabel}>
    <ArrowRight size={13} aria-hidden="true" /><span>{routeLabel}</span>
  </span>;
  const hint = staleReview ? "批注所基于的提交已变更，请核对后重新选择。"
    : soloReview && !newWork ? "当前服务未开启 V9 新委托。可切到 V9 后继续交办这条批注。"
    : directReview ? "任务批注由团队接收。请移除收件人点名，或取消沿用原提交。"
    : route?.kind === "invalid" ? route.message : "";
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

  useImperativeHandle(ref, () => ({ insertReviewDraft, focus: () => editor.current?.focus() }));

  function cancelReviewBase() {
    draftStore.update({ content: { text, recipient: draftRecipient, recipientRoleId } });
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
    {!!room.queue?.length && onCancelQueued && <section className="mh-queued-messages" aria-label="消息队列">
      <div><strong>排队 {room.queue.length}</strong>
        <button type="button" className="button secondary" disabled={sending} onClick={() => onCancelQueued()}>清空队列</button>
      </div>
      <ol>{room.queue.map((item) => <li key={item.id}>
        <span title={item.text}>{item.text || "含附件的消息"}</span>
        <small>{item.roleIds.map((id) => `@${roles.find((role) => role.id === id)?.handle ?? id}`).join("、")}</small>
        <button type="button" className="icon-button" disabled={sending} aria-label={`取消排队消息 ${item.text || "含附件的消息"}`}
          title="取消排队" onClick={() => onCancelQueued(item.id)}><X size={13} aria-hidden="true" /></button>
      </li>)}</ol>
    </section>}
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
      {reviewTaskHead && <div className="mh-review-base" data-stale={staleReview || undefined}>
        <span>{staleReview ? "原批注提交 " : "基于本任务提交 "}<code title={reviewTaskHead}>{reviewTaskHead.slice(0, 12)}</code>{staleReview ? " 已失效" : " 修订"}</span>
        <div className="mh-review-base-actions">
          <button type="button" className="icon-button" aria-label="取消沿用当前任务提交" title="取消沿用当前任务提交"
            onClick={cancelReviewBase}><X size={13} aria-hidden="true" /></button>
        </div>
      </div>}
      {v9 && <div className="mh-composer-address">
        {routePreview}
        {approval ? <small>{destination ? `${destination.branch} · ${destination.head.slice(0, 8)}` : "请选择执行分支"}</small>
          : explicitRecipient ? <small>正文点名优先</small>
          : !reviewTaskHead && <div className="mh-composer-recipients" role="group" aria-label="选择下一条消息的接收方">
            {team && route?.kind !== "neon" && (team.neonRoleId || recipient?.id !== team.astraRoleId) &&
              <button type="button" disabled={sending || !!phase || composing} onClick={() => selectRecipient()}>切回团队</button>}
            {leads.map(role => route?.kind === "direct" && role.id === route.roleId ? null :
              <button type="button" key={role.id} disabled={sending || !!phase || composing}
                title={`与 ${role.displayName} 直聊`} aria-label={`${role.id === room.conversationRoleId ? "切回" : "发给"} @${role.handle}`}
                onClick={() => selectRecipient(role.id)}>@{role.handle}</button>)}
            {others.length > 0 && <select aria-label="其他直聊角色" value="" disabled={sending || !!phase || composing}
              onChange={event => selectRecipient(event.target.value)}>
              <option value="" disabled>{leads.length ? "其他角色" : "选择角色"}</option>
              {others.map(role => <option key={role.id} value={role.id}>@{role.handle}</option>)}
            </select>}
          </div>}
        {model && recipient && !approval && !reviewTaskHead && onModel && <button type="button" className="mh-recipient-model"
          aria-label={`设置 @${recipient.handle} 的房间模型`} title={`房间配置 · ${model}`} onClick={() => onModel(recipient.id)}>
          <span>{model}</span><ChevronDown size={13} />
        </button>}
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
              return <button type="button" role="option" key={`${file.source}:${file.path}`} id={`${listId}-${position}`}
                aria-selected={position === highlight} className="mh-mention-option"
                onMouseDown={(event) => event.preventDefault()} onClick={() => selectFile(file)}>
                <span className="mh-file-suggestion-icon"><FileCode2 size={16} aria-hidden="true" /></span>
                <span><strong className="mh-file-suggestion-path" title={file.path}>{file.path}</strong><small>{fileSourceLabel(file.source)}</small></span>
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
        <AddImagesButton onAdd={media.addImages} />
        <button type="button" className="icon-button mh-mention-button" onClick={() => insertAtCaret("@")}
          aria-label={roles.length ? "点名角色" : "引用文件"} title="点名角色或查找文件">
          <AtSign size={16} aria-hidden="true" />
        </button>
        <button type="button" className="icon-button mh-source-toggle" aria-pressed={source} disabled={composing}
          onClick={() => { setSource(!source); editor.current?.focus(); }}
          aria-label={source ? "返回 Markdown 排版" : "Markdown 源码"} title={source ? "返回 Markdown 排版" : "Markdown 源码"}>
          <Code2 size={16} aria-hidden="true" />
        </button>
        {!v9 && routePreview}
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
          {workTarget && !plan?.proposal && (!org || org.phase === "done") && <button type="button" className="button"
            title="从当前工作区发起工程委托，Astra 可派发子任务并组织验收"
            disabled={sendDisabled || !canStartWork} onClick={() => { void submit("work"); }}>
            交给 Astra 执行
          </button>}
          <button type="submit" className="button primary mh-send" disabled={sendDisabled || !!(waitingForPlan && plan?.loading)}
            aria-keyshortcuts="Control+Enter Meta+Enter" title="⌘ / Ctrl + Enter 发送">
            {encoding ? "读取图片中" : sending || phase ? "发送中" : waitingForPlan ? plan?.loading ? "核对中" : "核对方案" : approval ? destination ? "执行" : "选择目标" : queueSend ? "排在当前轮后" : "发送"} <ArrowUp size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
    </form>
  </div>;
}
