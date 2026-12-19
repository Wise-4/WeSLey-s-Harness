import type { AgentToolActivity, TurnActivity, TurnTiming } from "@myharness/shared";
import { Check, ChevronDown, ChevronUp, CircleAlert, Copy, Square } from "lucide-react";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { findRoleMentions, type EmptyFailure, type RoleProfile } from "@myharness/shared";
import { ActivityRail, ThoughtStep, ToolSteps } from "../shared/ActivityRail.js";
import { RoleAvatar, roleTone } from "../shared/Avatar.js";
import { firstMessageLine, MessageMarkdown } from "./MessageMarkdown.js";
import type { ConfigOption, LiveTurn } from "../shared/types.js";
import type { ChatDisplay, CollapseAllSignal, MessageFolds } from "./timeline-types.js";

const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
export function Timestamp({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()} title={date.toLocaleString("zh-CN")}>{timeFormat.format(date)}</time>;
}

export function ConfigBadges({ options }: { options?: ConfigOption[] }) {
  const model = options?.find(({ key }) => key === "model")?.currentValue;
  const effort = options?.find(({ key }) => key === "effort")?.currentValue;
  const speed = options?.find(({ key }) => key === "speed")?.currentValue;
  return <>{typeof model === "string" && <span className="mh-model-tag" title={model}>{model}</span>}
    {typeof effort === "string" && <span className="mh-model-tag mh-effort-tag" title="本轮思考深度">{effort}</span>}
    {(speed === true || speed === "fast") && <span className="mh-model-tag" title="本轮速度">快速</span>}</>;
}

export function CollapseToggle({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  return <button type="button" className="mh-collapse-toggle" aria-expanded={!collapsed}
    aria-label={collapsed ? "展开消息" : "收起消息"} title={collapsed ? "展开消息" : "收起消息"} onClick={onToggle}>
    {collapsed ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronUp size={13} aria-hidden="true" />}
    <span>{collapsed ? "展开" : "收起"}</span>
  </button>;
}

export function useMessageFold(folds: MessageFolds, id: number, signal?: CollapseAllSignal) {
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

export function CopyMarkdown({ text }: { text?: string }) {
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

export function ResponseTiming({ timing }: { timing: TurnTiming }) {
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

export function MessageHeading({ role, at, human, humanName, options, live, children }: {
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

export function AgentBody({ text, activity, display, roles, live, startedAt, durationMs }: {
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

export function MentionText({ text, roles }: { text: string; roles: ReadonlyMap<string, RoleProfile> }) {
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

export const stopLabels: Record<string, string> = {
  adapter_cancelled: "适配器已中断回复", cancelled: "回复已中断", max_tokens: "达到输出上限", max_turn_requests: "达到请求上限", refusal: "角色拒绝回复",
};

export function FailedReply({ failure, recovered }: { failure: EmptyFailure; recovered: boolean }) {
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
