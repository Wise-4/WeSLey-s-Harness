import type { EngineeringResult, HandoffView, OrganizationState, RoleProfile, RoomEvent } from "@myharness/shared";
import { AlignLeft, ArrowUpRight, FileSearch, GitCompareArrows, Info, MessagesSquare, Reply } from "lucide-react";
import { createContext, useContext, useState } from "react";
import { firstMessageLine, MessageMarkdown } from "./MessageMarkdown.js";
import type { DraftQuote } from "./room-drafts.js";
import type { MemorySource, MessageDraft } from "../shared/types.js";

export interface AnswerControls {
  onRecords?(eventId: number): void;
  onQuote?(quote: DraftQuote, explainWith?: string): void;
  onLocate(id: number): void;
  neonId?: string;
  taskSourceEventId?: number;
  diffCommit?: string;
  onTaskDiff?(): void;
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

export function Answer({ event, text, author, roles, resultEvent, focused, expanded, report = false }: {
  event: RoomEvent; text: string; author?: RoleProfile;
  roles: ReadonlyMap<string, RoleProfile>; resultEvent?: RoomEvent;
  focused?: boolean; expanded?: boolean; report?: boolean;
}) {
  const controls = useContext(AnswerActions);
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
  const exit = brief?.verification.match(/^\[.*\] exit=(-?\d+)/u)?.[1];
  const quote = () => ({
    id: resultEvent?.id ?? event.id,
    label: [resultEvent ? "Astra" : author?.displayName, firstMessageLine(summary)]
      .filter(Boolean).join(" · "),
  });
  function toggle(which: AnswerDetail) {
    const next = detail === which ? undefined : which;
    openDetails.delete(key);
    if (next) openDetails.set(key, next);
    if (openDetails.size > 100) openDetails.delete(openDetails.keys().next().value!);
    setDetail(next);
  }
  if (!report) return <div className="mh-answer" data-result={result?.kind} data-compact={compact || undefined}>
    <MessageMarkdown text={summary} roles={roles} compact={compact} />
    <div className="mh-answer-tools mh-reply-actions">
      {long && !expanded && !focused && <button type="button" aria-expanded={detail === "raw"} onClick={() => toggle("raw")}>
        <AlignLeft size={14} />{detail === "raw" ? "收起原文" : "完整答复"}</button>}
      {controls?.onQuote && <>
        <button type="button" title="引用追问" onClick={() => controls.onQuote?.(quote())}><Reply size={15}/>引用追问</button>
        {controls.neonId && controls.neonId !== author?.id && <button type="button" className="mh-explain"
          title="让 Neon 解释" onClick={() => controls.onQuote?.(quote(), controls.neonId)}><MessagesSquare size={15}/>让 Neon 解释</button>}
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
