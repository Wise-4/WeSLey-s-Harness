import type { EngineeringResult, HandoffView, OrganizationState, RoleProfile, RoomEvent } from "@myharness/shared";
import { AlignLeft, ArrowUpRight, FileSearch, FileSpreadsheet, GitCompareArrows, Info, MessagesSquare, Reply, ScanSearch } from "lucide-react";
import { createContext, useContext, useRef, useState } from "react";
import { firstMessageLine, MessageMarkdown } from "./MessageMarkdown.js";
import { verificationDraftQuote, type DraftQuote } from "./room-drafts.js";
import type { MemorySource, MessageDraft } from "../shared/types.js";
import "../styles/answers.css";

export interface AnswerControls {
  onRecords?(eventId: number): void;
  onQuote?(quote: DraftQuote, explainWith?: string): void;
  onLocate(id: number): void;
  neonId?: string;
  astraId?: string;
  archived?: boolean;
  taskSourceEventId?: number;
  diffCommit?: string;
  panelCommit?: string;
  onTaskDiff?(): void;
  onOpenDelivery?(): void;
}

export const AnswerActions = createContext<AnswerControls | null>(null);
// 房间忙闲只影响接手选项，避免每次状态变化都重绘普通答复。
export const HandoffActions = createContext<{
  astraId?: string; blocked?: string; selections: ReadonlyMap<number, number>;
  roomId: string; previews: Map<string, HandoffView>;
  onOpen(hit: MemorySource): void; onSend?(draft: MessageDraft): Promise<void>; holdPosition(): void;
} | null>(null);

type AnswerDetail = "raw" | "evidence" | "changes";
// 虚拟滚动和切房都会卸载消息行。仅保留最近展开的面板，正文仍来自事件窗口。
const openDetails = new Map<string, AnswerDetail>();

type Brief = NonNullable<OrganizationState["briefing"]> & {
  taskSourceEventId?: number; technicalResultEventId?: number; authorRoleId?: string;
  commit?: string; tree?: string; limitations?: string[]; evidenceEventIds?: number[];
};
type Result = EngineeringResult & { taskSourceEventId?: number; acceptanceRevision?: number };

// 旧简报没有结果 ID，仅合并同一轮、同一委托且原文相同的记录。
export function matchBriefings(events: RoomEvent[]) {
  const byId = new Map<number, RoomEvent>();
  const byTask = new Map<number, RoomEvent>();
  const linked = new Map<number, RoomEvent>();
  const narrated = new Set<number>();
  for (const event of events) {
    if (event.kind === "technical_result") {
      byId.set(event.id, event);
      const id = (event.payload as Result).taskSourceEventId;
      if (id) byTask.set(id, event);
    }
    if (event.kind !== "briefing") continue;
    const brief = event.payload as Brief;
    if (!brief.taskSourceEventId) continue;
    const source = brief.technicalResultEventId ? byId.get(brief.technicalResultEventId) : byTask.get(brief.taskSourceEventId);
    if (!source) continue;
    const result = source.payload as Result;
    if (result.taskSourceEventId !== brief.taskSourceEventId || brief.commit && brief.commit !== result.commit ||
        brief.tree && brief.tree !== result.snapshot?.worktreeTree ||
        !brief.technicalResultEventId && (event.mandateEpoch !== source.mandateEpoch || brief.summary !== result.summary)) continue;
    linked.set(event.id, source);
    narrated.add(source.id);
  }
  return { linked, narrated };
}

export function QuoteLink({ id }: { id: number }) {
  const actions = useContext(AnswerActions);
  return <button type="button" className="mh-source-quote" onClick={() => actions?.onLocate(id)}>
    <Reply size={13} />引用 #{id}<ArrowUpRight size={12} />
  </button>;
}

function selectedAnswerText(root: HTMLElement | null): string | undefined {
  const body = root?.querySelector(".mh-message-markdown");
  const selection = window.getSelection();
  if (!body || !selection || selection.isCollapsed || !selection.rangeCount) return undefined;
  const { anchorNode, focusNode } = selection;
  if (!anchorNode || !focusNode || !body.contains(anchorNode) || !body.contains(focusNode)) return undefined;
  const text = selection.toString();
  return text.trim() ? text : undefined;
}

export function Answer({ event, text, author, roles, resultEvent, focused, expanded, report = false }: {
  event: RoomEvent; text: string; author?: RoleProfile;
  roles: ReadonlyMap<string, RoleProfile>; resultEvent?: RoomEvent;
  focused?: boolean; expanded?: boolean; report?: boolean;
}) {
  const controls = useContext(AnswerActions);
  const answerRef = useRef<HTMLDivElement>(null);
  const selectionRef = useRef<string | undefined>(undefined);
  const key = event.roomId + ":" + event.id + (report ? ":sources" : "");
  const [detail, setDetail] = useState(() => openDetails.get(key));
  const brief = event.kind === "briefing" ? event.payload as Brief : undefined;
  const result = (event.kind === "technical_result" ? event : resultEvent)?.payload as Result | undefined;
  const summary = result?.summary ?? text;
  // 短 SQL、表格和列表中的空行不应让完整解答被过早折叠。
  const long = summary.length > 560 || summary.split("\n", 24).length >= 24;
  const compact = long && !expanded && !focused && detail !== "raw";
  const original = brief?.technicalResultEventId;
  const sources = result?.evidenceEventIds ?? brief?.evidenceEventIds ?? [];
  const limits = result?.limitations ?? brief?.limitations ?? [];
  const experiment = result?.experiment;
  const commit = result?.commit ?? brief?.commit;
  const tree = result?.snapshot?.worktreeTree ?? brief?.tree;
  const files = brief?.files ?? [];
  const hasProof = !!(sources.length || brief?.verification || original && result || tree);
  const currentDiff = commit && commit === controls?.diffCommit && controls.taskSourceEventId &&
    controls.taskSourceEventId === (result?.taskSourceEventId ?? brief?.taskSourceEventId) && controls.onTaskDiff;
  const panelShowsLimits = !!commit && controls?.panelCommit === commit &&
    controls.taskSourceEventId === (result?.taskSourceEventId ?? brief?.taskSourceEventId);
  const artifact = currentDiff && controls?.onOpenDelivery && files.find(file => /\.csv$/iu.test(file));
  const exit = brief?.verification.match(/^\[.*\] exit=(-?\d+)/u)?.[1];
  const ordinary = !report && event.kind === "agent_message" && !result;
  const canVerify = ordinary && !!controls?.onQuote && !!controls?.astraId && !controls?.archived;
  const firstSource = sources[0];
  const primarySource = original && !result ? { id: original, label: "技术原文" }
    : firstSource !== undefined ? { id: firstSource, label: commit ? "回归结果" : "证据" }
    : original ? { id: original, label: "技术原文" } : undefined;
  const quote = () => ({
    id: resultEvent?.id ?? event.id,
    label: [resultEvent ? "Astra" : author?.displayName, firstMessageLine(summary)]
      .filter(Boolean).join(" · "),
  });
  function verifyQuote() {
    const selected = selectionRef.current ?? selectedAnswerText(answerRef.current);
    selectionRef.current = undefined;
    const astraId = controls?.astraId;
    if (!astraId) return undefined;
    return verificationDraftQuote({
      eventId: event.id,
      label: [author?.displayName, firstMessageLine(summary), selected ? "选区" : undefined].filter(Boolean).join(" · "),
      authorName: author?.displayName ?? author?.handle,
      self: author?.id === astraId,
      astraId,
      selection: selected,
    });
  }
  function toggle(which: AnswerDetail) {
    const next = detail === which ? undefined : which;
    openDetails.delete(key);
    if (next) openDetails.set(key, next);
    if (openDetails.size > 100) openDetails.delete(openDetails.keys().next().value!);
    setDetail(next);
  }
  if (!report) return <div className="mh-answer" data-result={result?.kind} data-compact={compact || undefined}
    data-ordinary={ordinary || undefined} ref={answerRef}>
    <MessageMarkdown text={summary} roles={roles} compact={compact} />
    {artifact && <button className="mh-answer-delivery" type="button" onClick={controls.onOpenDelivery}>
      <FileSpreadsheet aria-hidden="true" size={18} />
      <strong title={artifact}>{artifact}</strong>
      <span>核对交付</span><ArrowUpRight aria-hidden="true" size={15} />
    </button>}
    {(limits.length > 0 || primarySource) && <div className="mh-answer-facts" data-warning={limits.length > 0 || undefined}>
      {limits.length > 0 && (panelShowsLimits ? <button type="button" className="mh-answer-source" onClick={() => controls.onRecords?.(event.id)}>
        <Info size={13} aria-hidden="true" />未验证 {limits.length} 项 · 查看限制
      </button> : <ul className="mh-answer-limits" aria-label="关键限制">
        {limits.map((item, index) => <li key={index}><Info size={13} aria-hidden="true" /><span>未验证 · {item}</span></li>)}
      </ul>)}
      {primarySource && <button type="button" className="mh-answer-source" onClick={() => controls?.onLocate(primarySource.id)}>
        <ArrowUpRight size={13} aria-hidden="true" />{primarySource.label} #{primarySource.id}
      </button>}
    </div>}
    <div className="mh-answer-tools mh-reply-actions">
      {long && !expanded && !focused && <button type="button" aria-expanded={detail === "raw"} onClick={() => toggle("raw")}>
        <AlignLeft size={14} />{detail === "raw" ? "收起原文" : "完整答复"}</button>}
      {controls?.onQuote && <>
        <button type="button" title="引用追问" onClick={() => controls.onQuote?.(quote())}><Reply size={15}/>引用追问</button>
        {controls.neonId && controls.neonId !== author?.id && <button type="button" className="mh-explain"
          title="让 Neon 解释" onClick={() => controls.onQuote?.(quote(), controls.neonId)}><MessagesSquare size={15}/>让 Neon 解释</button>}
        {canVerify && <button type="button" className="mh-verify-draft" title="把这条答复带入只读核实"
          onPointerDown={() => { selectionRef.current = selectedAnswerText(answerRef.current); }}
          onClick={() => { const draft = verifyQuote(); if (draft) controls?.onQuote?.(draft); }}>
          <ScanSearch size={15} aria-hidden="true" />带入核实草稿</button>}
      </>}
      {controls?.onRecords && (hasProof || brief || result || !!(event.payload as {handoff?:unknown})?.handoff ||
        !!(event.payload as {memorySources?:unknown[]})?.memorySources?.length) &&
        <button type="button" title="查看记录" onClick={() => controls.onRecords?.(event.id)}><FileSearch size={15} />查看记录</button>}
    </div>
  </div>;
  return <div className="mh-answer" data-result={result?.kind}>
    {experiment && <dl className="mh-experiment">
      <dt>预期</dt><dd>{experiment.expectation}</dd>
      <dt>实测</dt><dd>{experiment.observation}</dd>
      <dt>范围</dt><dd>{experiment.scope}</dd>
    </dl>}
    {brief?.verification && <p className="mh-proof-preview">{exit === undefined ? firstMessageLine(brief.verification)
      : exit === "0" ? "回归验证通过" : "验证退出码 " + exit}{tree && result && " · 树 " + tree.slice(0, 9)}</p>}
    {original && !result && <div className="mh-answer-tools mh-answer-version">
      <button type="button" onClick={() => controls?.onLocate(original)}>技术原文 #{original}<ArrowUpRight size={13}/></button>
      {commit && <code title={commit}>提交 {commit.slice(0, 9)}</code>}
      {tree && <code title={tree}>树 {tree.slice(0, 9)}</code>}
    </div>}
    {limits.map((item, index) => <p key={index} className="mh-result-limit"><Info size={14}/><span>未验证 · {item}</span></p>)}
    {result && summary !== text && <details className="mh-answer-extra" open={focused || undefined}>
      <summary>{author?.displayName ?? "团队"} 的补充说明</summary>
      <MessageMarkdown text={text} roles={roles} />
    </details>}
    <div className="mh-answer-tools">
      {hasProof && <button type="button" aria-expanded={detail === "evidence"} onClick={() => toggle("evidence")}>
        <FileSearch size={14} />{detail === "evidence" ? "收起依据" : "查看依据"}</button>}
      {(commit || files.length > 0) && <button type="button" title={files.length ? files.slice(0, 5).join("\n") : commit}
        aria-expanded={detail === "changes"} onClick={() => toggle("changes")}>
        <GitCompareArrows size={14} />{detail === "changes" ? "收起改动" : "看改动"}</button>}
    </div>
    {detail === "evidence" && <div className="mh-answer-detail">
      {tree && <code title={tree}>验证树 {tree.slice(0, 10)}{result?.acceptanceRevision !== undefined && " · 验收版本 " + result.acceptanceRevision}</code>}
      {brief?.verification && <pre>{brief.verification}</pre>}
      <div className="mh-answer-tools">
        {original && result && <button type="button" onClick={() => controls?.onLocate(original)}>技术原文 #{original}<ArrowUpRight size={13}/></button>}
        {sources.map((id, index) => <button type="button" key={id} onClick={() => controls?.onLocate(id)}>
          {commit && index < 2 ? index === 0 ? "回归结果" : "审查记录" : "证据"} #{id}<ArrowUpRight size={13}/></button>)}
      </div>
    </div>}
    {detail === "changes" && <div className="mh-answer-detail">
      {commit && <code title={commit}>本地提交 {commit.slice(0, 10)}</code>}
      {!!files.length && <ul>{files.map(file => <li key={file}><code>{file}</code></li>)}</ul>}
      {currentDiff && <div className="mh-answer-tools"><button type="button" onClick={currentDiff}>查看当前任务 Diff <ArrowUpRight size={13}/></button></div>}
    </div>}
  </div>;
}
