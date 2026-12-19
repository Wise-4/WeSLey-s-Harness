import type { HandoffCase, TaskMemory } from "@myharness/shared";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { MemorySource } from "../shared/types.js";
import "../styles/task-note.css";

// 侧栏更改接手范围时，只重新核对正在显示、引用了这条原件的回执。
export const taskChanges = new EventTarget();

const statuses: Record<TaskMemory["status"], string> = {
  diagnosis: "已诊断", poc: "已做实验", verified: "已验收", paused: "已暂停", decision: "待决定",
  proposal: "已有方案", discussed: "已讨论", running: "进行中", ended: "已结束",
};
const versions: Record<HandoffCase["version"], string> = {
  same: "版本一致", changed: "版本已变化", unverified: "版本待核对", "other-workspace": "跨工作区 · 需复核",
};
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

export function TaskNote({ item, onOpen, onExpand, children }: {
  item: TaskMemory | HandoffCase; onOpen?(hit: MemorySource): void; onExpand?(): void; children?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const handoff = "version" in item;
  const summary = item.summary.replace(/^[#]{1,6}\s+/u, "");
  function source(eventId: number, label: string, accessibleLabel = label) {
    return <button type="button" key={eventId} className="mh-note-link" aria-label={accessibleLabel + " #" + eventId} onClick={() => onOpen?.({
      workspaceId: item.workspaceId, roomId: item.roomId, sourceEventId: eventId,
    })}>{label} #{eventId}<ArrowUpRight size={12} aria-hidden="true" /></button>;
  }
  return <article className="mh-task-note" data-expanded={expanded || undefined} data-excluded={item.excluded || undefined}>
    <header>
      <span>{handoff && item.workspaceName + " / "}{item.roomTitle}{item.archived && " · 已归档"}</span>
      <span>{statuses[item.status]}</span>
      {handoff && <span data-version={item.version}>{versions[item.version]}</span>}
      {item.excluded && <span>已排除</span>}
    </header>
    <h4>{item.goal}</h4>
    {(!handoff || !onOpen) && summary !== item.goal && <p>{summary}</p>}
    {handoff && onOpen && <p><b>下一步</b>{item.next}</p>}
    {onOpen && <div className="mh-note-controls">
      <button type="button" className="mh-note-link" aria-label={expanded ? "收起详情" : "查看详情"}
        aria-expanded={expanded} onClick={() => { if (!expanded) onExpand?.(); setExpanded(!expanded); }}>
        {expanded ? "收起" : "详情"}<ChevronDown size={13} aria-hidden="true" />
      </button>
      {source(item.sourceEventId, "原件", "查看原件")}
      {children}
    </div>}
    {expanded && <>
      <dl>
        {handoff && <><dt>上次结论</dt><dd>{summary}</dd></>}
        {!!item.progress?.length && <><dt>进展</dt><dd>{item.progress.join("\n")}</dd></>}
        {!!item.completed.length && <><dt>已完成</dt><dd>{item.completed.join("\n")}</dd></>}
        {!!item.remaining.length && <><dt>待完成</dt><dd>{item.remaining.join("\n")}</dd></>}
        {!!item.corrections.length && <><dt>纠正</dt><dd>{item.corrections.join("\n")}</dd></>}
        {item.cause && <><dt>根因归纳</dt><dd>{item.cause}</dd></>}
        {!!item.attempts.length && <><dt>失败尝试</dt><dd>{item.attempts.join("\n")}</dd></>}
        {item.reuse && <><dt>复用建议</dt><dd>{item.reuse}</dd></>}
        {!!item.limitations.length && <><dt>适用限制</dt><dd>{item.limitations.join("\n")}</dd></>}
        {!handoff && <><dt>下一步</dt><dd>{item.next}</dd></>}
        {item.commit && <><dt>上次提交</dt><dd><code>{item.commit}</code></dd></>}
        {handoff && item.currentHead && <><dt>当前提交</dt><dd><code>{item.currentHead}</code></dd></>}
        {item.tree && <><dt>验证树</dt><dd><code>{item.tree}</code></dd></>}
        {item.acceptanceRevision !== undefined && <><dt>验收版本</dt><dd>{item.acceptanceRevision}</dd></>}
      </dl>
      {(item.cause || item.reuse) && <small>根因与建议来自历史归纳，需结合当前任务复核。</small>}
      <div className="mh-note-evidence">
        <time dateTime={new Date(item.updatedAt).toISOString()}>{dateFormat.format(item.updatedAt)}</time>
        {item.taskEventId !== item.sourceEventId && source(item.taskEventId, "原始委托")}
        {item.evidence.map(({ eventId, label }) => eventId !== item.sourceEventId && eventId !== item.taskEventId && source(eventId, label))}
      </div>
    </>}
  </article>;
}
