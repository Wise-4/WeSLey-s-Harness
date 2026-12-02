import {
  AtSign, ArrowDown, ArrowRight, ArrowUp, BookOpen, Bot, Check, ChevronDown, ClipboardCheck, FlaskConical, GitCommitHorizontal,
  ListChecks, MessageSquare, RotateCcw, ShieldCheck, SlidersHorizontal, Terminal, UserRound,
} from "lucide-react";
import {
  memo, useId, useLayoutEffect, useRef, useState,
  type FormEvent, type KeyboardEvent, type ReactNode, type UIEvent,
} from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { CommandSpec, RoleProfile } from "@myharness/shared";
import { MemorySourceBadges, memorySources } from "./Memory.js";
import type { ConfigOption, LiveTurn, MemoryHit, MessageDraft, RoomDetail, RoomEvent } from "./types.js";
import "./chat.css";

const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const visibleEvents = new Set<RoomEvent["kind"]>([
  "human_message", "agent_message", "experiment_result", "test_result",
  "audit_verdict", "commit_created", "plan_adopted", "restart_detected", "handoff_queued",
]);
const markdownPlugins = [remarkGfm];
const markdownComponents: Components = {
  a: ({ href, title, children }) => href && /^(?:https?:\/\/|mailto:)/i.test(href) ? (
    <a href={href} title={title} target="_blank" rel="noreferrer noopener">{children}</a>
  ) : <span title={title}>{children}</span>,
  img: ({ alt }) => <span>{alt}</span>,
};

const MessageMarkdown = memo(function MessageMarkdown({ text }: { text: string }) {
  return <div className="mh-message-markdown">
    <Markdown skipHtml remarkPlugins={markdownPlugins} components={markdownComponents}>{text}</Markdown>
  </div>;
});

function Timestamp({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()} title={date.toLocaleString("zh-CN")}>{timeFormat.format(date)}</time>;
}

function RoleAvatar({ human = false }: { human?: boolean }) {
  const Icon = human ? UserRound : Bot;
  return <span className={`mh-avatar mh-avatar--${human ? "human" : "agent"}`}>
    <Icon size={15} aria-hidden="true" />
  </span>;
}

function ConfigBadges({ options }: { options?: ConfigOption[] }) {
  const model = options?.find(({ key }) => key === "model")?.currentValue;
  const effort = options?.find(({ key }) => key === "effort")?.currentValue;
  return <>{typeof model === "string" && <span className="mh-model-tag" title="本轮模型">{model}</span>}
    {typeof effort === "string" && <span className="mh-model-tag mh-effort-tag" title="本轮思考深度">{effort}</span>}</>;
}

function MessageHeading({ role, at, human, options, live }: {
  role?: RoleProfile;
  at: number;
  human?: boolean;
  options?: ConfigOption[];
  live?: boolean;
}) {
  return <div className="mh-message-heading">
    <strong>{human ? "你" : role?.displayName ?? "角色"}</strong>
    {role && <span className="mh-handle">@{role.handle}</span>}
    <ConfigBadges options={options} />
    {live && <span className="mh-live-tag"><i aria-hidden="true" /> 正在回复</span>}
    <Timestamp at={at} />
  </div>;
}

type Activity = Pick<LiveTurn, "thought" | "tool">;

function ThoughtAndTools({ activity }: { activity: Activity }) {
  return <>
    {activity.thought && <details className="mh-stream-detail">
      <summary><ChevronDown size={13} aria-hidden="true" /> 思考</summary>
      <pre>{activity.thought}</pre>
    </details>}
    {activity.tool.length > 0 && <details className="mh-stream-detail">
      <summary><ChevronDown size={13} aria-hidden="true" /> 工具活动</summary>
      <ul>{activity.tool.map((tool, index) => <li key={index}>{tool}</li>)}</ul>
    </details>}
  </>;
}

function LiveMessage({ turn, role }: { turn: LiveTurn; role?: RoleProfile }) {
  return <article className="mh-message mh-message--agent">
    <RoleAvatar />
    <div className="mh-message-content">
      <MessageHeading role={role} at={turn.startedAt} options={turn.configOptions} live />
      <ThoughtAndTools activity={turn} />
      {turn.text && <MessageMarkdown text={turn.text} />}
    </div>
  </article>;
}

function ChatMessage({ event, role, adopted, focused, onAdopt, onOpenSource }: {
  event: RoomEvent;
  role?: RoleProfile;
  adopted: boolean;
  focused: boolean;
  onAdopt: (event: RoomEvent) => void;
  onOpenSource: (hit: MemoryHit) => void;
}) {
  const human = event.kind === "human_message";
  const payload = event.payload as { configOptions?: ConfigOption[]; stopReason?: string; activity?: Activity } | undefined;
  const body = event.contentText;
  const sources = memorySources(event);
  if (!body && !payload?.activity?.thought && !payload?.activity?.tool?.length && !sources.length && !focused) return null;
  const cancelled = payload?.stopReason === "cancelled";
  return <article id={`event-${event.id}`} tabIndex={-1} data-memory-target={focused || undefined}
    className={`mh-message mh-message--${human ? "human" : "agent"}`}>
    <RoleAvatar human={human} />
    <div className="mh-message-content">
      <MessageHeading role={role} human={human} at={event.createdAt} options={payload?.configOptions} />
      {payload?.activity && <ThoughtAndTools activity={payload.activity} />}
      {body && (human ? <div className="mh-human-text">{body.split(/(@[a-z0-9][a-z0-9_-]*)/i).map((part, index) =>
        part.startsWith("@") && index % 2 ? <span className="mh-inline-mention" key={index}>{part}</span> : part,
      )}</div> : <MessageMarkdown text={body} />)}
      <MemorySourceBadges hits={sources} onOpen={onOpenSource} />
      {!human && (body || cancelled) && <div className="mh-message-actions">
        {cancelled ? <span className="mh-message-note">回复已中断</span>
          : adopted ? <span className="mh-message-note mh-adopted"><Check size={13} aria-hidden="true" /> 已采纳</span>
          : <button type="button" className="mh-adopt" onClick={() => onAdopt(event)}>
            <ClipboardCheck size={14} aria-hidden="true" /> 采纳为当前方案
          </button>}
      </div>}
    </div>
  </article>;
}

function CommandEvidence({ event, focused }: { event: RoomEvent; focused: boolean }) {
  const experiment = event.kind === "experiment_result";
  const evidence = event.payload as {
    code?: number | null; command?: CommandSpec; output?: string; signal?: string; timedOut?: boolean; truncated?: boolean;
  } | undefined;
  const argv = evidence?.command && [evidence.command.command, ...evidence.command.args];
  const result = evidence?.timedOut ? "超时" : typeof evidence?.code === "number" ? `退出码 ${evidence.code}` : evidence?.signal;
  const description = experiment ? event.contentText?.split("\n", 1)[0] : undefined;
  return <EvidenceCard event={event} focused={focused} Icon={experiment ? FlaskConical : Terminal}
    title={experiment ? "隔离实验" : "测试结果"} result={result}
    tone={evidence?.code === 0 ? "good" : result ? "warn" : undefined}>
    {description && <p>{description}</p>}
    {argv && <code className="mh-command" title={JSON.stringify(argv)}>{argv.map((arg) => /\s|^$/.test(arg) ? JSON.stringify(arg) : arg).join(" ")}</code>}
    {evidence?.output && <details className="mh-stream-detail mh-command-output" open={focused || undefined}>
      <summary><ChevronDown size={13} aria-hidden="true" /> 命令输出{evidence.truncated ? "（已截断）" : ""}</summary>
      <pre>{evidence.output}</pre>
    </details>}
  </EvidenceCard>;
}

function EvidenceCard({ event, focused, Icon, title, result, tone, children }: {
  event: RoomEvent;
  focused: boolean;
  Icon: typeof Terminal;
  title: string;
  result?: string;
  tone?: "good" | "warn";
  children?: ReactNode;
}) {
  return <article id={`event-${event.id}`} tabIndex={-1} data-memory-target={focused || undefined}
    className={`mh-evidence${tone ? ` mh-evidence--${tone}` : ""}`}>
    <div className="mh-evidence-header">
      <Icon size={15} aria-hidden="true" />
      <strong>{title}</strong>
      {result && <span className="mh-evidence-result">{result}</span>}
      <Timestamp at={event.createdAt} />
    </div>
    {children}
  </article>;
}

function TimelineEvent({ event, roles, adopted, currentBranch, focused, onAdopt, onOpenSource }: {
  event: RoomEvent;
  roles: Map<string, RoleProfile>;
  adopted: boolean;
  currentBranch?: string;
  focused: boolean;
  onAdopt: (event: RoomEvent) => void;
  onOpenSource: (hit: MemoryHit) => void;
}) {
  const role = roles.get(event.actorId);
  switch (event.kind) {
    case "human_message":
    case "agent_message":
      return <ChatMessage event={event} role={role} adopted={adopted} focused={focused} onAdopt={onAdopt} onOpenSource={onOpenSource} />;
    case "experiment_result":
    case "test_result":
      return <CommandEvidence event={event} focused={focused} />;
    case "audit_verdict": {
      const verdict = event.payload as { pass?: boolean; tree?: string } | undefined;
      return <EvidenceCard event={event} focused={focused} Icon={ShieldCheck} title="审计结论"
        result={verdict?.pass === true ? "通过" : verdict?.pass === false ? "待修复" : undefined}
        tone={verdict?.pass === true ? "good" : verdict?.pass === false ? "warn" : undefined}>
        <p>{role?.displayName}{role && verdict?.tree ? " · " : ""}{verdict?.tree && <code title={verdict.tree}>{verdict.tree.slice(0, 12)}</code>}</p>
        {event.contentText && event.contentText.trim() !== "AUDIT_PASS" && <MessageMarkdown text={event.contentText} />}
      </EvidenceCard>;
    }
    case "commit_created": {
      const branch = (event.payload as { branch?: string } | undefined)?.branch ?? currentBranch;
      return <EvidenceCard event={event} focused={focused} Icon={GitCommitHorizontal} title="已提交到本地" tone="good">
        {branch && <p><code>{branch}</code></p>}
        {event.contentText && <code className="mh-commit-sha">{event.contentText}</code>}
      </EvidenceCard>;
    }
    case "plan_adopted": {
      const plan = event.payload as { version?: number } | undefined;
      return <EvidenceCard event={event} focused={focused} Icon={ListChecks} title={plan?.version ? `已采纳 Plan v${plan.version}` : "已采纳方案"} tone="good">
        {focused && event.contentText && <MessageMarkdown text={event.contentText} />}
      </EvidenceCard>;
    }
    case "restart_detected":
      return <EvidenceCard event={event} focused={focused} Icon={RotateCcw} title="守护进程重启，等待继续" tone="warn" />;
    case "handoff_queued": {
      const id = (event.payload as { targetRoleId?: string } | undefined)?.targetRoleId;
      const target = id ? roles.get(id) : undefined;
      return <EvidenceCard event={event} focused={focused} Icon={ArrowRight} title="交棒已登记"
        result={target ? `→ @${target.handle}` : undefined}>
        {event.contentText && <MessageMarkdown text={event.contentText} />}
      </EvidenceCard>;
    }
    default:
      return focused && <EvidenceCard event={event} focused={focused} Icon={BookOpen} title="原始记录">
        {event.contentText && <MessageMarkdown text={event.contentText} />}
      </EvidenceCard>;
  }
}

export function ChatTimeline({ room, roles, focusedSource, onOpenSource, onAdopt }: {
  room: RoomDetail;
  roles: RoleProfile[];
  focusedSource?: RoomEvent;
  onOpenSource: (hit: MemoryHit) => void;
  onAdopt: (event: RoomEvent) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  const roleById = new Map(roles.map((role) => [role.id, role]));

  function jumpToLatest() {
    followTail.current = true;
    setShowLatest(false);
    const view = scroller.current;
    if (view) view.scrollTop = view.scrollHeight;
  }

  useLayoutEffect(() => {
    followTail.current = true;
    setShowLatest(false);
  }, [room.id]);
  useLayoutEffect(() => {
    const view = scroller.current;
    if (view && followTail.current) view.scrollTop = view.scrollHeight;
  }, [room.id, room.events, room.liveTurns]);

  useLayoutEffect(() => {
    if (!focusedSource || focusedSource.roomId !== room.id) return;
    const view = scroller.current;
    const element = document.getElementById(`event-${focusedSource.id}`);
    if (!view || !element || !view.contains(element)) return;
    followTail.current = false;
    const bounds = element.getBoundingClientRect();
    view.scrollTop += bounds.top - view.getBoundingClientRect().top - Math.max(12, (view.clientHeight - bounds.height) / 3);
    element.focus({ preventScroll: true });
    setShowLatest(view.scrollHeight - view.scrollTop - view.clientHeight >= 64);
  }, [focusedSource, room.id]);

  function trackScroll({ currentTarget }: UIEvent<HTMLDivElement>) {
    const nearTail = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 64;
    followTail.current = nearTail;
    setShowLatest(!nearTail);
  }

  const target = focusedSource?.roomId === room.id ? focusedSource : undefined;
  const events = room.events.filter(({ id, kind }) => visibleEvents.has(kind) || id === target?.id);
  if (target && !events.some(({ id }) => id === target.id)) {
    events.push(target);
    events.sort((left, right) => left.seq - right.seq);
  }
  return <section className="mh-timeline" aria-label="房间消息">
    <div className="mh-timeline-scroll" ref={scroller} onScroll={trackScroll} tabIndex={0}>
      <div className="mh-timeline-content">
        {events.length === 0 && room.liveTurns.length === 0 && <div className="mh-chat-empty">
          <span><MessageSquare size={23} aria-hidden="true" /></span>
          <strong>发一条消息开始协作</strong>
          <p>用 @ 点名角色，讨论方案或直接开工。</p>
        </div>}
        {events.map((event) => <TimelineEvent key={event.id} event={event} roles={roleById} focused={event.id === target?.id}
          currentBranch={event.kind === "commit_created" && event.contentText === room.taskState.finalCommitSha ? room.taskState.taskBranch : undefined}
          adopted={room.plan?.sourceEventId === event.id} onAdopt={onAdopt} onOpenSource={onOpenSource} />)}
        {room.liveTurns.map((turn) => <LiveMessage key={turn.turnId} turn={turn} role={roleById.get(turn.roleId)} />)}
      </div>
    </div>
    {showLatest && <button type="button" className="button secondary mh-latest-button" onClick={jumpToLatest}>
      <ArrowDown size={14} aria-hidden="true" /> 回到最新
    </button>}
  </section>;
}

interface Mention {
  start: number;
  end: number;
  query: string;
}

function mentionAt(text: string, caret: number): Mention | undefined {
  const match = /@([a-z0-9_-]*)$/i.exec(text.slice(0, caret));
  if (!match || (match.index > 0 && /[a-z0-9_@.-]/i.test(text.charAt(match.index - 1)))) return;
  const suffix = /^[a-z0-9_-]*/i.exec(text.slice(caret))?.[0] ?? "";
  return { start: match.index, end: caret + suffix.length, query: match[1]!.toLowerCase() };
}

interface CommandFields {
  command: string;
  args: string;
}

const emptyCommand: CommandFields = { command: "", args: "" };

function commandFrom({ command, args }: CommandFields): CommandSpec | undefined {
  return command.trim() ? { command: command.trim(), args: args.split(/\r?\n/).filter(Boolean) } : undefined;
}

function CommandInputs({ label, value, onChange }: {
  label: string;
  value: CommandFields;
  onChange: (value: CommandFields) => void;
}) {
  return <fieldset className="mh-command-fields">
    <legend>{label}</legend>
    <input className="field" aria-label={`${label}可执行文件`} placeholder="可执行文件，如 node"
      value={value.command} onChange={(event) => onChange({ ...value, command: event.target.value })} />
    <textarea className="field" rows={2} aria-label={`${label}参数`} placeholder="每行一个参数"
      value={value.args} onChange={(event) => onChange({ ...value, args: event.target.value })} />
  </fieldset>;
}

export function Composer({ room, roles, sending, onSend, onOverride }: {
  room: RoomDetail;
  roles: RoleProfile[];
  sending: boolean;
  onSend: (draft: MessageDraft) => Promise<void>;
  onOverride: (role: RoleProfile) => void;
}) {
  return <RoomComposer key={room.id} roles={roles} sending={sending} onSend={onSend} onOverride={onOverride} />;
}

function RoomComposer({ roles, sending, onSend, onOverride }: {
  roles: RoleProfile[];
  sending: boolean;
  onSend: (draft: MessageDraft) => Promise<void>;
  onOverride: (role: RoleProfile) => void;
}) {
  const [text, setText] = useState("");
  const [test, setTest] = useState(emptyCommand);
  const [experiment, setExperiment] = useState(emptyCommand);
  const [caret, setCaret] = useState(0);
  const [index, setIndex] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const draftRevision = useRef(0);
  const submitting = useRef(false);
  const listId = useId();
  const currentMention = !dismissed && focused ? mentionAt(text, caret) : undefined;
  const matches = currentMention ? roles.filter(({ handle, displayName }) =>
    handle.toLowerCase().includes(currentMention.query) || displayName.toLowerCase().includes(currentMention.query)) : [];
  const highlight = Math.min(index, Math.max(0, matches.length - 1));
  const expanded = matches.length > 0;

  function updateText(value: string, position: number) {
    draftRevision.current++;
    setText(value);
    setCaret(position);
    setIndex(0);
    setDismissed(false);
  }

  function placeCaret(position: number) {
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(position, position);
    });
  }

  function selectRole(role: RoleProfile) {
    if (!currentMention) return;
    const location = currentMention.start;
    const mention = `@${role.handle} `;
    updateText(text.slice(0, location) + mention + text.slice(currentMention.end), location + mention.length);
    placeCaret(location + mention.length);
  }

  function openMentions() {
    const start = textarea.current?.selectionStart ?? text.length;
    const end = textarea.current?.selectionEnd ?? start;
    const marker = start && /[a-z0-9_@.-]/i.test(text.charAt(start - 1)) ? " @" : "@";
    updateText(text.slice(0, start) + marker + text.slice(end), start + marker.length);
    placeCaret(start + marker.length);
  }

  async function submit() {
    const trimmed = text.trim();
    if (!trimmed || sending || submitting.current) return;
    const revision = draftRevision.current;
    submitting.current = true;
    try {
      await onSend({ text: trimmed, test: commandFrom(test), experiment: commandFrom(experiment) });
      if (draftRevision.current === revision) {
        updateText("", 0);
        setTest(emptyCommand);
        setExperiment(emptyCommand);
      }
    } catch {
      // The room reports the failed request. Keep the submitted draft available.
    } finally {
      submitting.current = false;
    }
  }

  function handleKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (expanded) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setIndex((highlight + (event.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
        return;
      }
      if (!event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
        event.preventDefault();
        selectRole(matches[highlight]!);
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
    <form className="mh-composer" onSubmit={handleSubmit}>
      <textarea ref={textarea} className="mh-composer-input" rows={2} aria-label="发消息" placeholder="输入消息，用 @ 点名角色…"
        value={text} aria-autocomplete="list" aria-controls={expanded ? listId : undefined}
        aria-activedescendant={expanded ? `${listId}-${highlight}` : undefined}
        onChange={(event) => updateText(event.target.value, event.target.selectionStart)}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        onSelect={(event) => {
          if (event.currentTarget.selectionStart !== caret) {
            setCaret(event.currentTarget.selectionStart);
            setIndex(0);
            setDismissed(false);
          }
        }}
        onKeyDown={handleKey} />
      {expanded && <div className="mh-mentions" role="listbox" id={listId} aria-label="可点名的角色">
        {matches.map((role, position) => <button type="button" role="option" key={role.id} id={`${listId}-${position}`}
          aria-selected={position === highlight} className="mh-mention-option"
          onMouseDown={(event) => event.preventDefault()} onClick={() => selectRole(role)}>
          <RoleAvatar />
          <span><strong>@{role.handle}</strong><small>{role.displayName}</small></span>
        </button>)}
      </div>}
      <div className="mh-composer-bar">
        <button type="button" className="icon-button mh-mention-button" onClick={openMentions} aria-label="点名角色" title="点名角色" disabled={!roles.length}>
          <AtSign size={17} aria-hidden="true" />
        </button>
        <details className="mh-command-settings">
          <summary title="为本条消息配置测试或实验命令"><Terminal size={16} aria-hidden="true" /> 命令</summary>
          <div className="mh-command-settings-fields">
            <CommandInputs label="测试命令" value={test} onChange={(value) => { draftRevision.current++; setTest(value); }} />
            <CommandInputs label="实验命令" value={experiment} onChange={(value) => { draftRevision.current++; setExperiment(value); }} />
          </div>
        </details>
        <div className="mh-room-role-buttons">
          {roles.map((role) => <button key={role.id} type="button" className="mh-room-role"
            onClick={() => onOverride(role)} aria-label={`临时模型设置 @${role.handle}`} title={`临时模型设置 @${role.handle}`}>
            <SlidersHorizontal size={13} aria-hidden="true" /> @{role.handle}
          </button>)}
        </div>
        <button type="submit" className="button primary mh-send" disabled={sending || !text.trim()} title="Enter 发送，Shift + Enter 换行">
          {sending ? "发送中" : "发送"} <ArrowUp size={15} aria-hidden="true" />
        </button>
      </div>
    </form>
  </div>;
}
