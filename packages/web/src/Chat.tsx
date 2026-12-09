import type { AgentToolActivity, TurnActivity } from "@myharness/shared";
import {
  AtSign, ArrowDown, ArrowRight, ArrowUp, BookOpen, Check, ChevronDown, ChevronUp, CircleAlert, Copy, FileCode2,
  GitCommitHorizontal, ListChecks, MessageSquare, PanelRight, RotateCcw, ShieldX, Square, Terminal, X,
} from "lucide-react";
import {
  memo, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type FormEvent, type KeyboardEvent, type ReactNode, type Ref, type UIEvent,
} from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  findRoleMentions, maskRoleMentionCode, normalizeRoleHandle, resolveMessageRoutePreview, roleHandlePattern,
  type CommandSpec, type DecisionCard, type EmptyFailure, type MemoryUndonePayload, type MemoryUpdatedPayload, type MessageMedia, type MessageImageInput,
  type OrganizationState, type RoleProfile, type RoomFileReference,
} from "@myharness/shared";
import { ActivityRail, ThoughtStep, ToolSteps } from "./ActivityRail.js";
import { RoleAvatar, roleTone } from "./Avatar.js";
import { CodeBlock } from "./CodeBlock.js";
import { errorText } from "./api.js";

import { MarkdownLink } from "./MarkdownLink.js";
import { MemorySourceBadges, memorySources } from "./MemorySourceBadges.js";
import { MemoryWriteNotice } from "./MemoryWriteNotice.js";
import { AddImagesButton, DraftMedia, StoredMessageMedia, fileSourceLabel, useComposerMedia, useFileSuggestions } from "./MessageMedia.js";
import { defaultOperatorProfile, type OperatorProfile } from "./preferences.js";
import type { ConfigOption, LiveTurn, MemoryHit, MessageDraft, RoomDetail, RoomEvent } from "./types.js";
import "./chat.css";

const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const visibleEvents = new Set<RoomEvent["kind"]>([
  "human_message", "agent_message", "test_result", "commit_created", "decision_requested", "briefing",
  "restart_detected", "quota_exhausted", "paused",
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

function MessageHeading({ role, at, human, humanName, options, live, children }: {
  role?: RoleProfile;
  at: number;
  human?: boolean;
  humanName?: string;
  options?: ConfigOption[];
  live?: boolean;
  children?: ReactNode;
}) {
  return <div className="mh-message-heading">
    <strong>{human ? humanName || "你" : role?.displayName ?? "角色"}</strong>
    {role && <span className="mh-handle">@{role.handle}</span>}
    <ConfigBadges options={options} />
    {live && <span className="mh-live-tag"><i aria-hidden="true" /> 正在回复</span>}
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

function LiveMessage({ turn, role, rolesByHandle, display, stopping, onStop, collapseAllSignal }: {
  turn: LiveTurn; role?: RoleProfile; display: ChatDisplay; rolesByHandle: ReadonlyMap<string, RoleProfile>; stopping: boolean; onStop: () => void;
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
      <MessageHeading role={role} at={turn.startedAt} options={display === "briefing" ? undefined : turn.configOptions} live>
        <CopyMarkdown text={turn.text} />
        <CollapseToggle collapsed={collapsed} onToggle={() => setCollapsed((value) => !value)} />
        <button className="mh-turn-stop" type="button" aria-label={role ? `停止 @${role.handle}` : "停止回合"}
          title="仅停止此回合" disabled={stopping} onClick={onStop}>
          <Square size={11} aria-hidden="true" /> {stopping ? "停止中" : "停止"}
        </button>
      </MessageHeading>
      {collapsed
        ? <button type="button" className="mh-message-collapsed" onClick={() => setCollapsed(false)}>
          {collapseSummary(turn.text, "正在回复（点击展开）")}
        </button>
        : <AgentBody text={turn.text} activity={turn} display={display} roles={rolesByHandle} live startedAt={turn.startedAt} />}
    </div>
  </article>;
}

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
  cancelled: "回复已中断", max_tokens: "达到输出上限", max_turn_requests: "达到请求上限", refusal: "角色拒绝回复",
};

type RetryTurn = (turnId: string) => void;

function FailedReply({ failure, turnId, onRetry, busy }: { failure: EmptyFailure; turnId?: string; onRetry?: RetryTurn; busy?: boolean }) {
  return <div className="mh-failed-reply">
    <strong><CircleAlert size={14} aria-hidden="true" />{failure.reason === "tool_denied" ? "工具被拒绝，角色未给出回复" : "工具运行失败，角色未给出回复"}</strong>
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

function ChatMessage({ event, role, rolesByHandle, display, operator, focused, onOpenSource, retryableTurnIds, onRetry, retryBusy, collapseAllSignal }: {
  event: RoomEvent;
  role?: RoleProfile;
  rolesByHandle: ReadonlyMap<string, RoleProfile>;
  display: ChatDisplay;
  operator: OperatorProfile;
  focused: boolean;
  onOpenSource: (hit: MemoryHit) => void;
  retryableTurnIds?: string[];
  onRetry: RetryTurn;
  retryBusy: boolean;
  collapseAllSignal?: CollapseAllSignal;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const human = event.kind === "human_message";
  useEffect(() => {
    // Human bubbles stay readable so the conversation outline remains scannable.
    if (!human && collapseAllSignal) setCollapsed(collapseAllSignal.collapsed);
  }, [collapseAllSignal?.version, human]);
  const payload = event.payload as (MessageMedia & {
    configOptions?: ConfigOption[]; stopReason?: string; activity?: TurnActivity; emptyFailure?: EmptyFailure; turnId?: string; durationMs?: number;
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
        <CopyMarkdown text={body} />
        <CollapseToggle collapsed={folded} onToggle={() => setCollapsed((value) => !value)} />
      </MessageHeading>
      {folded ? <button type="button" className="mh-message-collapsed" onClick={() => setCollapsed(false)}>
        {collapseSummary(body, hasMedia ? "包含附件或文件引用" : payload?.emptyFailure ? "回复失败（点击展开）" : "已收起消息")}
      </button> : <>
        {human ? (body && <div className="mh-human-text"><MentionText text={body} roles={rolesByHandle} /></div>)
          : <AgentBody text={body} activity={payload?.activity} display={display} roles={rolesByHandle} durationMs={payload?.durationMs} />}
        {hasMedia && <StoredMessageMedia roomId={event.roomId} attachments={payload?.attachments ?? []} references={payload?.fileReferences ?? []} />}
        {payload?.emptyFailure && <FailedReply failure={payload.emptyFailure} turnId={turnId} busy={retryBusy}
          onRetry={turnId && retryableTurnIds?.includes(turnId) ? onRetry : undefined} />}
        <MemorySourceBadges hits={sources} onOpen={onOpenSource} />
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

function EvidenceCard({ event, focused, Icon, title, result, tone, collapsible, preview, copyText, collapseAllSignal, children }: {
  event: RoomEvent;
  focused: boolean;
  Icon: typeof Terminal;
  title: string;
  result?: string;
  tone?: "good" | "warn";
  collapsible?: boolean;
  preview?: string;
  copyText?: string;
  collapseAllSignal?: CollapseAllSignal;
  children?: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    if (collapseAllSignal) setCollapsed(collapseAllSignal.collapsed);
  }, [collapseAllSignal?.version]);
  const folded = !!collapsible && collapsed && !focused;
  return <article id={`event-${event.id}`} tabIndex={-1} data-memory-target={focused || undefined}
    data-collapsed={folded || undefined}
    className={`mh-evidence${tone ? ` mh-evidence--${tone}` : ""}`}>
    <div className="mh-evidence-header">
      <Icon size={15} aria-hidden="true" />
      <strong>{title}</strong>
      {result && <span className="mh-evidence-result">{result}</span>}
      <Timestamp at={event.createdAt} />
      {copyText && <CopyMarkdown text={copyText} />}
      {collapsible && <CollapseToggle collapsed={folded} onToggle={() => setCollapsed((value) => !value)} />}
    </div>
    {folded
      ? <button type="button" className="mh-message-collapsed" onClick={() => setCollapsed(false)}>
        {collapseSummary(preview, `${title}（点击展开）`)}
      </button>
      : children}
  </article>;
}

type DecisionChoice = { cardId: string; optionId: string };
type Decide = (cardId: string, optionId: string) => Promise<void>;
type OpenStage = (nodeId?: string) => void;

function DecisionNotice({ card, event, focused, active, selected, disabled, onDecide }: {
  card: DecisionCard; event?: RoomEvent; focused?: boolean; active: boolean; selected?: string; disabled: boolean; onDecide: Decide;
}) {
  return <article id={event && `event-${event.id}`} tabIndex={-1} data-memory-target={focused || undefined}
    className="mh-decision" data-active={active || undefined}>
    <header className="mh-evidence-header">
      {selected ? <Check size={15} aria-hidden="true" /> : <ListChecks size={15} aria-hidden="true" />}
      <strong>{selected ? "已拍板" : active ? "待我拍板" : "拍板记录"}</strong>
      {event && <Timestamp at={event.createdAt} />}
    </header>
    <p>{card.question}</p>
    <div className="mh-decision-options" role="group" aria-label="拍板选项">
      {card.options.map(({ id, label }) => <button key={id} type="button" className="button secondary"
        aria-pressed={selected === id} disabled={!active || disabled || !!selected}
        onClick={() => { void onDecide(card.id, id); }}>
        {selected === id && <Check size={14} aria-hidden="true" />}{label}
      </button>)}
    </div>
  </article>;
}

function ProcessCapsule({ label, live, nodeId, onOpenStage, children }: {
  label: string; live?: boolean; nodeId?: string; onOpenStage?: OpenStage; children?: ReactNode;
}) {
  const content = <><i aria-hidden="true" /><span title={label}>{label}</span></>;
  return <div className="mh-process" data-live={live || undefined}>
    {onOpenStage
      ? <button type="button" className="mh-process-link" onClick={() => onOpenStage(nodeId)}>
        {content}<PanelRight size={13} aria-hidden="true" /><span className="mh-process-action">查看舞台</span>
      </button>
      : <span className="mh-process-link">{content}</span>}
    {children}
  </div>;
}

function TimelineEvent({ event, roles, rolesByHandle, display, operator, currentBranch, focused, onOpenSource, retryableTurnIds, onRetry, retryBusy, undoneMemory, decision, omitBriefingSummary, collapseAllSignal }: {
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
  decision: Pick<Parameters<typeof DecisionNotice>[0], "active" | "selected" | "disabled" | "onDecide">;
  omitBriefingSummary?: boolean;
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
        onOpenSource={onOpenSource} retryableTurnIds={retryableTurnIds} onRetry={onRetry} retryBusy={retryBusy}
        collapseAllSignal={collapseAllSignal} />;
    case "test_result":
      return <CommandEvidence event={event} focused={focused} />;
    case "commit_created": {
      const branch = (event.payload as { branch?: string } | undefined)?.branch ?? currentBranch;
      return <EvidenceCard event={event} focused={focused} Icon={GitCommitHorizontal} title="已提交到本地" tone="good">
        {branch && <p><code>{branch}</code></p>}
        {event.contentText && <code className="mh-commit-sha">{event.contentText}</code>}
      </EvidenceCard>;
    }
    case "decision_requested":
      return <DecisionNotice card={event.payload as DecisionCard} event={event} focused={focused} {...decision} />;
    case "briefing": {
      const brief = event.payload as NonNullable<OrganizationState["briefing"]>;
      return <EvidenceCard event={event} focused={focused} Icon={ListChecks} title={omitBriefingSummary ? "交付验证与改动" : "neon 简报"}
        tone="good" collapsible preview={omitBriefingSummary ? `${brief.files.length} 个改动文件` : brief.summary}
        copyText={brief.summary} collapseAllSignal={collapseAllSignal}>
        {!omitBriefingSummary && <MessageMarkdown text={brief.summary} roles={rolesByHandle} />}
        {(brief.verification || brief.files.length > 0) && <details className="mh-stream-detail mh-command-output" open={omitBriefingSummary || undefined}>
          <summary><ChevronDown size={13} aria-hidden="true" />{brief.verification ? "验证结果 · " : ""}{brief.files.length} 个改动文件</summary>
          {brief.verification && <pre>{brief.verification}</pre>}
          {!!brief.files.length && <ul>{brief.files.map((file) => <li key={file}><code>{file}</code></li>)}</ul>}
        </details>}
      </EvidenceCard>;
    }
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
    case "paused":
    case "quota_exhausted":
      return <EvidenceCard event={event} focused={focused} Icon={CircleAlert} title={event.kind === "paused" ? "任务已暂停" : "模型额度受限"} tone="warn">
        {event.contentText && <p>{event.contentText}</p>}
      </EvidenceCard>;
    default:
      return focused && <EvidenceCard event={event} focused={focused} Icon={BookOpen} title="原始记录">
        {event.contentText && <MessageMarkdown text={event.contentText} />}
      </EvidenceCard>;
  }
}

export function ChatTimeline({ room, roles, display = "briefing", operator = defaultOperatorProfile, focusedSource, onOpenSource, onStopTurn, stoppingTurnIds, onRetry, retryBusy, onLoadHistory, onDecide, onOpenStage, collapseAllSignal }: {
  room: RoomDetail;
  roles: RoleProfile[];
  display?: ChatDisplay;
  operator?: OperatorProfile;
  focusedSource?: RoomEvent;
  onOpenSource: (hit: MemoryHit) => void;
  onStopTurn: (turnId: string) => void;
  stoppingTurnIds?: ReadonlySet<string>;
  onRetry: RetryTurn;
  retryBusy: boolean;
  onLoadHistory?(until?: number, signal?: AbortSignal): Promise<boolean>;
  onDecide?: Decide;
  onOpenStage?: OpenStage;
  collapseAllSignal?: CollapseAllSignal;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const anchor = useRef<{ first?: number; height: number } | undefined>(undefined);
  const historyRequest = useRef<AbortController | undefined>(undefined);
  const firstEventId = room.events[0]?.id;
  const source = focusedSource?.roomId === room.id ? focusedSource : undefined;
  const seekingSource = source !== undefined && firstEventId !== undefined && source.id < firstEventId &&
    room.hasMoreEvents && !!onLoadHistory;
  const target = !seekingSource || historyError ? source : undefined;
  const roleById = useMemo(() => new Map(roles.map((role) => [role.id, role])), [roles]);
  const roleByHandle = useMemo(() => new Map(roles.map((role) => [normalizeRoleHandle(role.handle), role])), [roles]);

  function jumpToLatest() {
    followTail.current = true;
    setShowLatest(false);
    const view = scroller.current;
    if (view) view.scrollTop = view.scrollHeight;
  }

  async function readMore() {
    if (!onLoadHistory || !room.hasMoreEvents || historyRequest.current || seekingSource && !historyError) return;
    const view = scroller.current;
    if (!view) return;
    const request = new AbortController();
    historyRequest.current = request;
    if (!seekingSource) anchor.current = { first: firstEventId, height: view.scrollHeight };
    followTail.current = false;
    setLoadingHistory(true);
    setHistoryError("");
    try {
      const added = await onLoadHistory(seekingSource ? source.id : undefined, request.signal);
      if (!added) anchor.current = undefined;
      else if (anchor.current) anchor.current.height = view.scrollHeight;
    } catch (error) {
      if (!request.signal.aborted) setHistoryError(errorText(error));
      anchor.current = undefined;
    } finally {
      if (historyRequest.current === request) historyRequest.current = undefined;
      if (!request.signal.aborted) setLoadingHistory(false);
    }
  }

  useEffect(() => () => historyRequest.current?.abort(), []);
  useEffect(() => {
    if (!seekingSource || !onLoadHistory || !source) return;
    const request = new AbortController();
    setHistoryError("");
    void onLoadHistory(source.id, request.signal).catch((error: unknown) => {
      if (!request.signal.aborted) setHistoryError(errorText(error));
    });
    return () => request.abort();
  }, [seekingSource, onLoadHistory, source, firstEventId]);

  useLayoutEffect(() => {
    followTail.current = true;
    setShowLatest(false);
  }, [room.id]);
  useLayoutEffect(() => {
    const view = scroller.current;
    if (!view) return;
    if (anchor.current && anchor.current.first !== firstEventId) {
      view.scrollTop += view.scrollHeight - anchor.current.height;
      anchor.current = undefined;
    } else if (followTail.current && !seekingSource) view.scrollTop = view.scrollHeight;
  }, [room.id, room.events, room.liveTurns, room.retryableTurnIds, room.taskState.organization?.decision, display, firstEventId, seekingSource]);

  useLayoutEffect(() => {
    if (!target) return;
    const view = scroller.current;
    const element = document.getElementById(`event-${target.id}`);
    if (!view || !element || !view.contains(element)) return;
    followTail.current = false;
    const bounds = element.getBoundingClientRect();
    view.scrollTop += bounds.top - view.getBoundingClientRect().top - Math.max(12, (view.clientHeight - bounds.height) / 3);
    element.focus({ preventScroll: true });
    setShowLatest(view.scrollHeight - view.scrollTop - view.clientHeight >= 64);
  }, [target, room.id]);

  function trackScroll({ currentTarget }: UIEvent<HTMLDivElement>) {
    if (currentTarget.scrollTop < 72 && !historyError) void readMore();
    const nearTail = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 64;
    followTail.current = nearTail;
    setShowLatest(!nearTail);
  }

  const organization = room.taskState.organization;
  const activeCard = organization?.decision;
  const [accepted, setAccepted] = useState<DecisionChoice>();
  const deciding = useRef(false);
  async function choose(cardId: string, optionId: string) {
    if (!onDecide || deciding.current) return;
    deciding.current = true;
    try {
      await onDecide(cardId, optionId);
      setAccepted({ cardId, optionId });
    } catch { /* The room reports the failed request. */ }
    finally { deciding.current = false; }
  }

  const { events, undoneMemory, choices } = useMemo(() => {
    const list: RoomEvent[] = [];
    const undoneMemory = new Set<number>();
    const choices = new Map<string, string>();
    for (const event of room.events) {
      if (event.kind === "memory.undone") undoneMemory.add((event.payload as MemoryUndonePayload).eventId);
      if (event.kind === "human_message") {
        const choice = event.payload as DecisionChoice | undefined;
        if (choice?.cardId && choice.optionId) choices.set(choice.cardId, choice.optionId);
      }
      if (visibleEvents.has(event.kind) || event.id === target?.id) list.push(event);
    }
    if (target && !list.some(({ id }) => id === target.id)) list.push(target);
    return { events: target ? list.sort((left, right) => left.seq - right.seq) : list, undoneMemory, choices };
  }, [room.events, target]);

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
      return { entries: filtered as Array<RoomEvent | RoomEvent[]>, omitBriefingIds };
    }
    const result: Array<RoomEvent | RoomEvent[]> = [];
    const directRequests = new Set(events.filter((event) => event.kind === "human_message" &&
      findRoleMentions(event.contentText?.trimStart() ?? "")[0]?.start === 0).map(({ id }) => id));
    const briefTexts = new Set(events.filter(({ kind }) => kind === "briefing")
      .map(({ mandateEpoch, payload }) => `${mandateEpoch}:${((payload as OrganizationState["briefing"])?.summary ?? "").trim()}`));
    for (const event of events) {
      const payload = event.payload as { requestEventId?: number; instanceId?: string; cardId?: string; emptyFailure?: EmptyFailure } | undefined;
      const focused = target?.id === event.id;
      const isAgent = event.kind === "agent_message";
      const role = roleById.get(event.actorId);
      if (!focused && (event.kind === "human_message" && payload?.cardId ||
        isAgent && event.actorId === room.taskState.team?.neonRoleId && !payload?.emptyFailure &&
          briefTexts.has(`${event.mandateEpoch}:${(event.contentText ?? "").trim()}`))) continue;
      const astra = event.actorId === room.taskState.team?.astraRoleId || role?.handle === "astra";
      const process = event.kind === "test_result" || event.kind === "commit_created" ||
        isAgent && !payload?.emptyFailure && (payload?.instanceId || astra && payload?.requestEventId !== undefined && !directRequests.has(payload.requestEventId));
      if (process && !focused) {
        const previous = result.at(-1);
        if (Array.isArray(previous)) previous.push(event);
        else result.push([event]);
      } else result.push(event);
    }
    return { entries: result, omitBriefingIds };
  }, [display, events, roleById, room.taskState.team, target]);

  const hasCardEvent = events.some(({ kind, payload }) => kind === "decision_requested" && (payload as DecisionCard).id === activeCard?.id);
  function decisionProps(cardId?: string) {
    return {
      active: !!cardId && activeCard?.id === cardId,
      selected: cardId ? choices.get(cardId) ?? (accepted?.cardId === cardId ? accepted.optionId : undefined) : undefined,
      disabled: retryBusy || !!room.hasActiveJob || !onDecide,
      onDecide: choose,
    };
  }
  return <section className="mh-timeline" aria-label="房间消息" data-display={display}>
    <div className="mh-timeline-scroll" ref={scroller} onScroll={trackScroll} tabIndex={0}>
      <div className="mh-timeline-content">
        {room.hasMoreEvents && onLoadHistory && <div className="mh-history-start">
          <button type="button" className="button secondary" disabled={loadingHistory || !!seekingSource && !historyError} onClick={() => { void readMore(); }}>
            {loadingHistory || seekingSource && !historyError ? "正在加载历史…" : "加载更早消息"}
          </button>
          {historyError && <p role="alert">{historyError}</p>}
        </div>}
        {entries.length === 0 && !activeCard && room.liveTurns.length === 0 && <div className="mh-chat-empty">
          <span><MessageSquare size={22} aria-hidden="true" /></span>
          <strong>发一条消息开始协作</strong>
          <p>直接给 neon 发消息，或在开头 @ 单个角色直聊。</p>
          <div className="mh-chat-empty-hints">
            <span><kbd>@</kbd> 点名角色</span>
            <span><kbd>Enter</kbd> 发送</span>
            <span><kbd>Shift</kbd> + <kbd>Enter</kbd> 换行</span>
          </div>
        </div>}
        {entries.map((entry) => {
          if (Array.isArray(entry)) {
            const names = [...new Set(entry.filter(({ kind }) => kind === "agent_message").map(({ actorId }) => roleById.get(actorId)?.handle ?? actorId))];
            const label = names.length ? names.map((name) => `@${name}`).join("、") : "验证与交付";
            const last = entry.at(-1)!;
            const payload = last.payload as { instanceId?: string; requestEventId?: number } | undefined;
            const node = organization?.nodes.find(({ id, tier, roleId }) => payload?.instanceId
              ? id === payload.instanceId : tier === "astra" && roleId === last.actorId);
            const currentTask = last.mandateEpoch === room.taskState.mandateEpoch || (payload?.requestEventId !== undefined &&
              payload.requestEventId === room.taskState.taskSourceEventId);
            return <ProcessCapsule key={entry[0]!.id} label={`${label} · ${entry.length} 条执行记录`}
              onOpenStage={currentTask && organization ? onOpenStage : undefined} nodeId={node?.id} />;
          }
          const cardId = entry.kind === "decision_requested" ? (entry.payload as DecisionCard).id : undefined;
          return <TimelineEvent key={entry.id} event={entry} roles={roleById} rolesByHandle={roleByHandle}
            display={display} operator={operator} focused={entry.id === target?.id}
            currentBranch={entry.kind === "commit_created" && entry.contentText === room.taskState.finalCommitSha ? room.taskState.taskBranch : undefined}
            onOpenSource={onOpenSource} retryableTurnIds={room.retryableTurnIds} onRetry={onRetry} retryBusy={retryBusy}
            undoneMemory={undoneMemory.has(entry.id)} decision={decisionProps(cardId)}
            omitBriefingSummary={omitBriefingIds.has(entry.id)} collapseAllSignal={collapseAllSignal} />;
        })}
        {activeCard && !hasCardEvent && <DecisionNotice card={activeCard} {...decisionProps(activeCard.id)} />}
        {room.liveTurns.map((turn) => {
          const role = roleById.get(turn.roleId);
          const stopping = stoppingTurnIds?.has(turn.turnId) ?? false;
          const onStop = () => onStopTurn(turn.turnId);
          const nodes = organization?.nodes.filter(({ tier, roleId, status }) => tier !== "neon" && roleId === turn.roleId && status === "running");
          if (display === "briefing" && nodes?.length && turn.roleId !== room.taskState.team?.neonRoleId) {
            return <ProcessCapsule key={turn.turnId} label={`@${role?.handle ?? turn.roleId} · 执行中`} live
              onOpenStage={onOpenStage} nodeId={nodes.length === 1 ? nodes[0]?.id : undefined}>
              <button type="button" className="icon-button" disabled={stopping} onClick={onStop}
                aria-label={role ? `停止 @${role.handle}` : "停止回合"} title="仅停止此回合"><Square size={11} /></button>
            </ProcessCapsule>;
          }
          return <LiveMessage key={turn.turnId} turn={turn} role={role} rolesByHandle={roleByHandle} display={display}
            stopping={stopping} onStop={onStop} collapseAllSignal={collapseAllSignal} />;
        })}
      </div>
    </div>
    {showLatest && <button type="button" className="button secondary mh-latest-button" onClick={jumpToLatest}>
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

function RoomComposer({ room, roles, sending, onSend, onCancelQueued, ref }: ComposerProps) {
  const [text, setText] = useState("");
  const [reviewTaskHead, setReviewTaskHead] = useState<string>();
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [composing, setComposing] = useState(false);
  const [preview, setPreview] = useState(false);
  const [encoding, setEncoding] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [mentionLeft, setMentionLeft] = useState(0);
  const selection = useRef({ start: 0, end: 0 });
  const textarea = useRef<HTMLTextAreaElement>(null);
  const measure = useRef<CanvasRenderingContext2D | undefined>(undefined);
  const draftRevision = useRef(0);
  const submitting = useRef(false);
  const media = useComposerMedia(() => { draftRevision.current++; });
  const listId = useId();
  const currentMention = !dismissed && !composing && focused && !preview ? mentionAt(text, caret) : undefined;
  const query = currentMention?.query ?? "";
  const normalizedQuery = normalizeRoleHandle(query);
  const matches = currentMention && roleQuery.test(query) ? roles.filter(({ handle, displayName }) =>
    normalizeRoleHandle(handle).includes(normalizedQuery) || normalizeRoleHandle(displayName).includes(normalizedQuery)) : [];
  const fileOptions = useFileSuggestions(room.id, query, room.taskState.worktreePath);
  const optionCount = matches.length + fileOptions.files.length;
  const highlight = Math.min(index, Math.max(0, optionCount - 1));
  const expanded = !!currentMention;
  const activeOptionId = optionCount ? `${listId}-${highlight}` : undefined;
  const byHandle = new Map(roles.map((role) => [normalizeRoleHandle(role.handle), role]));
  const hasContent = !!text.trim() || media.images.length > 0;
  const draft: MessageDraft = {
    text,
    ...(reviewTaskHead && { reviewTaskHead }),
    ...(media.references.length > 0 && { fileReferences: media.references }),
  };
  const route = hasContent && !composing ? resolveMessageRoutePreview({ text }, roles, room) : undefined;
  const staleReview = !!reviewTaskHead && reviewTaskHead !== room.taskState.finalCommitSha;
  const directReview = !!reviewTaskHead && route?.kind === "direct";
  const invalidRoute = staleReview || directReview || route?.kind === "invalid";
  const recipient = route && route.kind !== "invalid" ? roles.find(({ id }) => id === route.roleId) : undefined;
  const routeLabel = route?.kind === "direct" && recipient ? `直聊 @${recipient.handle}` : "neon";
  const hint = staleReview ? "批注所基于的提交已变更，请核对后重新选择。"
    : directReview ? "任务批注由主脑接收。移除开头的点名，或取消沿用原提交。"
    : route?.kind === "invalid" ? route.message : "";
  const lastHumanText = useMemo(() =>
    room.events.findLast((event) => event.kind === "human_message" && !(event.payload as DecisionChoice | undefined)?.cardId && !!event.contentText?.trim())?.contentText ?? "", [room.events]);

  useLayoutEffect(() => {
    const input = textarea.current;
    if (!input || preview) return;
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 220) + "px";
    input.style.overflowY = input.scrollHeight > 220 ? "auto" : "hidden";
  }, [text, preview]);

  function positionMentions() {
    if (!expanded) return;
    const input = textarea.current;
    if (!input) return;
    const style = getComputedStyle(input);
    if (!measure.current) measure.current = document.createElement("canvas").getContext("2d") ?? undefined;
    const context = measure.current;
    const line = text.slice(0, caret).split("\n").at(-1) ?? "";
    let width = line.length * 8;
    if (context) {
      context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      width = context.measureText(line).width;
    }
    const paddingLeft = parseFloat(style.paddingLeft) || 12;
    const popupWidth = Math.min(320, Math.max(0, input.clientWidth - 16));
    const left = Math.max(8, Math.min(paddingLeft + width - input.scrollLeft - 12, input.clientWidth - popupWidth - 8));
    setMentionLeft(left);
  }

  useLayoutEffect(() => {
    if (expanded) positionMentions();
  }, [expanded, text, caret]);

  useLayoutEffect(() => {
    if (activeOptionId) document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" });
  }, [activeOptionId]);

  function updateText(value: string, position: number) {
    draftRevision.current++;
    setText(value);
    if (!value.trim()) setReviewTaskHead(undefined);
    setCaret(position);
    setIndex(0);
    setDismissed(false);
  }

  function placeCaret(position: number) {
    setPreview(false);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(position, position);
    });
  }

  function togglePreview() {
    if (composing) return;
    if (!preview) {
      selection.current = { start: textarea.current?.selectionStart ?? caret, end: textarea.current?.selectionEnd ?? caret };
      setFocused(false);
      setPreview(true);
    } else {
      setPreview(false);
      requestAnimationFrame(() => {
        textarea.current?.focus();
        textarea.current?.setSelectionRange(selection.current.start, selection.current.end);
      });
    }
  }

  function insertAtCaret(value: string, replace?: Mention) {
    const start = replace?.start ?? textarea.current?.selectionStart ?? text.length;
    const end = replace?.end ?? textarea.current?.selectionEnd ?? start;
    const left = text.slice(0, start);
    const prefix = /[A-Za-z0-9._%+@-]$/u.test(left) ? " " : "";
    const position = start + prefix.length + value.length;
    updateText(left + prefix + value + text.slice(end), position);
    placeCaret(position);
  }

  function selectRole(role: RoleProfile) {
    if (!currentMention) return;
    const token = findRoleMentions(text).find(({ start, end }) => start === currentMention.start && end >= caret);
    insertAtCaret(`@${role.handle} `, { ...currentMention, end: token?.end ?? caret });
  }

  function selectFile(file: RoomFileReference) {
    if (!currentMention || !media.addReference(file)) return;
    const { start, end } = currentMention;
    updateText(text.slice(0, start) + text.slice(end), start);
    placeCaret(start);
  }

  function insertReviewDraft(value: string, taskHead?: string) {
    const next = text.startsWith(value) ? text : text.trim() ? `${value}\n\n---\n\n${text}` : value;
    setReviewTaskHead(taskHead);
    updateText(next, value.length);
    placeCaret(value.length);
  }

  useImperativeHandle(ref, () => ({ insertReviewDraft, focus: () => textarea.current?.focus() }));

  function cancelReviewBase() {
    draftRevision.current++;
    setReviewTaskHead(undefined);
  }

  async function submit() {
    if (!hasContent || invalidRoute || sending || composing || submitting.current) return;
    const revision = draftRevision.current;
    submitting.current = true;
    let attachments: MessageImageInput[] = [];
    try {
      if (media.images.length) {
        setEncoding(true);
        try { attachments = await media.encodeImages(); }
        catch (cause) { media.setWarning(errorText(cause)); return; }
        finally { setEncoding(false); }
      }
      await onSend(attachments.length ? { ...draft, attachments } : draft);
      if (draftRevision.current === revision) {
        updateText("", 0);
        media.reset();
        setPreview(false);
      }
    } catch {
      // The room reports the failed request. Keep the submitted draft available.
    } finally {
      submitting.current = false;
    }
  }

  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (!expanded && !text && event.key === "ArrowUp" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      if (lastHumanText) {
        event.preventDefault();
        updateText(lastHumanText, lastHumanText.length);
        placeCaret(lastHumanText.length);
      }
      return;
    }
    if (expanded) {
      if (optionCount > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        setIndex((highlight + (event.key === "ArrowDown" ? 1 : optionCount - 1)) % optionCount);
        return;
      }
      if (optionCount > 0 && !event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
        event.preventDefault();
        if (highlight < matches.length) selectRole(matches[highlight]!);
        else selectFile(fileOptions.files[highlight - matches.length]!);
        return;
      }
      if (fileOptions.loading && !event.shiftKey && event.key === "Enter") {
        event.preventDefault();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissed(true);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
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
      onPaste={(event) => {
        const { clipboardData } = event;
        const files = Array.from(clipboardData.files).filter(({ type }) => type.startsWith("image/"));
        if (!files.length) for (const item of clipboardData.items) {
          if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
          const file = item.getAsFile();
          if (file) files.push(file);
        }
        if (!files.length || sending || encoding) return;
        if (!clipboardData.getData("text/plain")) event.preventDefault();
        media.addImages(files);
      }} onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        if (!sending && !encoding) setDragging(true);
      }} onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
      }} onDrop={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(false);
        if (!sending && !encoding) media.addImages(Array.from(event.dataTransfer.files));
      }}>
      {reviewTaskHead && <div className="mh-review-base" data-stale={staleReview || undefined}>
        <span>{staleReview ? "原批注提交 " : "基于本任务提交 "}<code title={reviewTaskHead}>{reviewTaskHead.slice(0, 12)}</code>{staleReview ? " 已失效" : " 修订"}</span>
        <div className="mh-review-base-actions">
          <button type="button" className="icon-button" aria-label="取消沿用当前任务提交" title="取消沿用当前任务提交"
            onClick={cancelReviewBase}><X size={13} aria-hidden="true" /></button>
        </div>
      </div>}
      {hint && <p className="mh-composer-error" role="status">{hint}</p>}
      {preview ? <div className="mh-composer-preview" role="region" aria-label="消息 Markdown 预览" tabIndex={0}>
        {text ? <MessageMarkdown text={text} roles={byHandle} /> : <p className="mh-mode-hint">暂无内容</p>}
      </div> : <div className="mh-composer-field" data-composing={composing || undefined}>
        <textarea ref={textarea} className="mh-composer-input" rows={2} aria-label="发消息" placeholder="输入消息，@ 点名或引用文件"
          value={text} aria-autocomplete="list" aria-controls={optionCount ? listId : undefined}
          aria-activedescendant={activeOptionId}
          onChange={(event) => updateText(event.target.value, event.target.selectionStart)}
          onScroll={positionMentions}
          onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
          onSelect={(event) => {
            if (event.currentTarget.selectionStart !== caret) {
              setCaret(event.currentTarget.selectionStart);
              setIndex(0);
              setDismissed(false);
            }
          }}
          onKeyDown={handleKey} />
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
      </div>}
      <DraftMedia images={media.images} references={media.references} warning={media.warning}
        onRemoveImage={media.removeImage} onRemoveReference={media.removeReference} />
      <div className="mh-composer-bar">
        <AddImagesButton disabled={sending || encoding} onAdd={media.addImages} />
        <button type="button" className="icon-button mh-mention-button" onClick={() => insertAtCaret("@")}
          aria-label={roles.length ? "点名角色" : "引用文件"} title="点名角色或查找文件">
          <AtSign size={16} aria-hidden="true" />
        </button>
        <button type="button" className="icon-button mh-preview-toggle" aria-pressed={preview} disabled={composing} onClick={togglePreview}
          aria-label={preview ? "返回编辑" : "Markdown 预览"} title={preview ? "返回编辑" : "Markdown 预览"}>
          <BookOpen size={16} aria-hidden="true" />
        </button>
        <span className="mh-composer-route" role="status" aria-label="消息接收方" title={routeLabel}>
          {route?.kind !== "direct" && <ArrowRight size={13} aria-hidden="true" />}{routeLabel}
        </span>
        <button type="submit" className="button primary mh-send" disabled={sending || encoding || composing || !hasContent || invalidRoute}
          title="Enter 发送，Shift + Enter 换行">
          {encoding ? "读取图片中" : sending ? "发送中" : "发送"} <ArrowUp size={15} aria-hidden="true" />
        </button>
      </div>
    </form>
  </div>;
}
