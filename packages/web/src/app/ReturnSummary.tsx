import { ArrowUpRight, ChevronDown, ChevronUp, History } from "lucide-react";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useState } from "react";
import type { RoomDetail } from "../shared/types.js";
import { buildReturnSummary, captureReturnWindow, type ReturnSummaryItem, type ReturnWindow } from "./attention-model.js";
import "../styles/attention.css";

interface ReturnSummaryProps {
  room: RoomDetail;
  captured: ReturnWindow;
  onLocateEvent(id: number): void;
  onProgress(): void;
}

function ReturnSummaryRow({ item, onLocateEvent, onProgress }: {
  item: ReturnSummaryItem;
  onLocateEvent(id: number): void;
  onProgress(): void;
}) {
  const eventId = item.eventId;
  const locate = eventId === undefined ? undefined : () => onLocateEvent(eventId);
  const content = <>
    <span className="mh-return-label">{item.label}</span>
    <span className="mh-return-text">{item.text}</span>
    {locate && <ArrowUpRight size={13} aria-hidden="true" />}
  </>;
  return <li className="mh-return-item" data-tone={item.tone}>
    {locate ? <button type="button" className="mh-return-item-main" title="定位到原始记录" onClick={locate}>{content}</button>
      : <span className="mh-return-item-main">{content}</span>}
    {item.action === "progress" && <button type="button" className="mh-return-action" onClick={onProgress}>处理</button>}
  </li>;
}

// The App owns this checkpoint so a lazy timeline remount cannot consume it twice.
export function useReturnWindow(room: RoomDetail | undefined, readActivity: Record<string, number>, ready: boolean) {
  const [captured, setCaptured] = useState<ReturnWindow>();
  const capture = useEffectEvent(() => {
    setCaptured(room && captureReturnWindow(room, readActivity, ready));
  });
  useLayoutEffect(() => { capture(); }, [room?.id, ready]);
  useEffect(() => {
    const visible = () => { if (document.visibilityState === "visible") capture(); };
    window.addEventListener("visibilitychange", visible, true);
    return () => window.removeEventListener("visibilitychange", visible, true);
  }, []);
  return captured?.roomId === room?.id ? captured : undefined;
}

export function ReturnSummary({ room, captured, onLocateEvent, onProgress }: ReturnSummaryProps) {
  const [folded, setFolded] = useState<{ entry: ReturnWindow; collapsed: boolean }>();
  const headingId = useId();
  const summary = useMemo(() => buildReturnSummary(room, captured), [room, captured]);
  if (!summary.show) return null;
  const collapsed = folded?.entry === captured ? folded.collapsed
    : summary.changes === 0 && !room.mainlineView?.needsDecision && room.status === "idle";
  const setCollapsed = (value: boolean) => setFolded({ entry: captured, collapsed: value });

  if (collapsed) {
    return <section className="mh-return-summary" aria-label="接续摘要">
      <button type="button" className="mh-return-collapsed" aria-expanded={false} onClick={() => setCollapsed(false)}>
        <History size={14} aria-hidden="true" />
        <span>{summary.badge}</span>
        <small>{summary.changes > 0 ? `${summary.changes} 项变化` : summary.items[0]?.text}</small>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
    </section>;
  }

  return <section className="mh-return-summary" aria-labelledby={headingId} data-scope={summary.scope}>
    <header className="mh-return-head">
      <div className="mh-return-title" id={headingId}>
        <History size={15} aria-hidden="true" />
        <strong>{summary.badge}</strong>
        {summary.partial && <span className="mh-return-partial" title="上次之后的记录未完整载入">部分</span>}
        {summary.changes > 0 && <span className="mh-return-count">{summary.changes} 项变化</span>}
      </div>
      <div className="mh-return-actions">
        <button type="button" className="mh-return-link" onClick={onProgress}>查看进展</button>
        <button type="button" className="icon-button mh-return-toggle" aria-label="收起接续摘要" title="收起接续摘要"
          aria-expanded={true} onClick={() => setCollapsed(true)}>
          <ChevronUp size={15} aria-hidden="true" />
        </button>
      </div>
    </header>
    {summary.items.length > 0 && <ul className="mh-return-items">
      {summary.items.map((item) => <ReturnSummaryRow key={item.key} item={item} onLocateEvent={onLocateEvent} onProgress={onProgress} />)}
    </ul>}
  </section>;
}
