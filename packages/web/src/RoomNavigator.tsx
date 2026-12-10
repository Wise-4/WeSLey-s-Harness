import { roomMilestoneLabels, type RoomMilestone } from "@myharness/shared";
import { ChevronDown, ChevronUp, List, RotateCcw } from "lucide-react";
import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { api, roomPath } from "./api.js";
import "./room-navigator.css";

const itemHeight = 40;
const viewportRows = 6;
const overscanRows = 3;
const railMarks = 9;

function currentIndex(items: RoomMilestone[], eventId: number | undefined) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (items[middle]!.id <= (eventId ?? Infinity)) low = middle + 1;
    else high = middle;
  }
  return Math.max(0, low - 1);
}

function adjacentTurn(items: RoomMilestone[], current: number, step: -1 | 1) {
  for (let index = current + step; index >= 0 && index < items.length; index += step) {
    if (items[index]!.kind === "human_message") return items[index];
  }
}

const milestoneText = ({ kind, summary }: RoomMilestone) => summary || roomMilestoneLabels[kind];
type MilestoneIndex = { milestones: RoomMilestone[]; throughId: number };

export const RoomNavigator = memo(function RoomNavigator({
  roomId, latestEventId, prefetch, readingEventId, onJump, pendingId, failure, onRetry,
}: {
  roomId: string;
  latestEventId?: number;
  prefetch?: boolean;
  readingEventId?: number;
  onJump: (eventId: number) => void;
  pendingId?: number;
  failure?: string;
  onRetry: () => void;
}) {
  const [items, setItems] = useState<RoomMilestone[]>([]);
  const [requested, setRequested] = useState(false);
  const [hasIndex, setHasIndex] = useState(false);
  const [indexFailed, setIndexFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [firstRow, setFirstRow] = useState(0);
  const through = useRef<number | undefined>(undefined);
  const root = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const current = currentIndex(items, readingEventId);
  const enabled = prefetch || requested || hasIndex;

  useEffect(() => {
    if (!enabled) return;
    if (through.current !== undefined && (latestEventId ?? 0) <= through.current && !indexFailed) return;
    const controller = new AbortController();
    void api<MilestoneIndex>(roomPath(roomId) + `/milestones?afterId=${through.current ?? 0}`, { signal: controller.signal })
      .then(({ milestones, throughId }) => {
        if (controller.signal.aborted) return;
        through.current = throughId;
        if (milestones.length) setItems((previous) => [...previous, ...milestones]);
        setHasIndex(true);
        setIndexFailed(false);
      }).catch(() => {
        if (!controller.signal.aborted) setIndexFailed(true);
      });
    return () => controller.abort();
  }, [enabled, roomId, latestEventId, attempt]);

  useLayoutEffect(() => {
    if (!open || !list.current) return;
    const element = list.current;
    element.scrollTop = Math.max(0, (current - Math.floor(viewportRows / 2)) * itemHeight);
    setFirstRow(Math.floor(element.scrollTop / itemHeight));
    setActive(current);
    element.focus();
  // Opening starts at the reading position. Scrolling the timeline must leave the directory cursor alone.
  }, [open, hasIndex]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  function move(index: number) {
    const element = list.current!;
    const top = index * itemHeight;
    const bottom = top + itemHeight;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (bottom > element.scrollTop + element.clientHeight) element.scrollTop = bottom - element.clientHeight;
    setFirstRow(Math.floor(element.scrollTop / itemHeight));
    setActive(index);
  }

  function inDirectory(event: KeyboardEvent<HTMLDivElement>) {
    let index: number;
    switch (event.key) {
      case "ArrowUp": index = active - 1; break;
      case "ArrowDown": index = active + 1; break;
      case "PageUp": index = active - viewportRows; break;
      case "PageDown": index = active + viewportRows; break;
      case "Home": index = 0; break;
      case "End": index = items.length - 1; break;
      case "Enter":
      case " ":
        event.preventDefault();
        if (items[active]) onJump(items[active].id);
        return;
      default: return;
    }
    event.preventDefault();
    if (items.length) move(Math.max(0, Math.min(items.length - 1, index)));
  }

  if (latestEventId === undefined && !items.length && !indexFailed) return null;
  const markCount = Math.min(railMarks, items.length);
  const marks = new Set<number>([current]);
  const previous = adjacentTurn(items, current, -1);
  const next = adjacentTurn(items, current, 1);
  for (let mark = 0; mark < markCount; mark++) {
    marks.add(Math.round(mark * (items.length - 1) / Math.max(1, markCount - 1)));
  }
  const start = Math.max(0, firstRow - overscanRows);
  const end = Math.min(items.length, firstRow + viewportRows + overscanRows + 1);
  const activeRendered = active >= start && active < end;
  return <nav ref={root} className="mh-room-navigator" aria-label="对话导航"
    onMouseEnter={() => setRequested(true)} onFocus={() => setRequested(true)} onKeyDown={(event) => {
    if (open && event.key === "Escape") {
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }
  }}>
    <button ref={trigger} className="icon-button" type="button" aria-label="对话目录" title="对话目录"
      aria-expanded={open} aria-controls={open ? listId : undefined} onClick={() => {
        setRequested(true);
        setOpen((value) => !value);
      }}><List size={15} /></button>
    <button className="icon-button" type="button" aria-label="上一轮" title="上一轮"
      disabled={!previous} onClick={() => previous && onJump(previous.id)}><ChevronUp size={15} /></button>
    {!!items.length && <div className="mh-navigator-marks">
      {[...marks].sort((a, b) => a - b).map((index) => {
        const item = items[index]!;
        const label = `${roomMilestoneLabels[item.kind]} · ${milestoneText(item)}`;
        return <button key={item.id} type="button" aria-current={index === current ? "location" : undefined}
          className="mh-navigator-mark" aria-label={label} data-label={label} data-kind={item.kind}
          onClick={() => onJump(item.id)} />;
      })}
    </div>}
    <button className="icon-button" type="button" aria-label="下一轮" title="下一轮"
      disabled={!next} onClick={() => next && onJump(next.id)}><ChevronDown size={15} /></button>
    {(open || pendingId !== undefined || failure) && <div className="mh-navigator-popover">
      {pendingId !== undefined && !failure && <div className="mh-navigator-status" role="status">正在定位…</div>}
      {failure && <div className="mh-navigator-status" role="alert">
        <span>{failure}</span>
        <button className="icon-button" type="button" aria-label="重试定位" title="重试定位" onClick={onRetry}><RotateCcw size={14} /></button>
      </div>}
      {open && <>
        <div className="mh-navigator-header"><strong>对话目录</strong><span>{items.length} 个定位点</span></div>
        {indexFailed && <button className="button secondary" type="button" onClick={() => setAttempt((value) => value + 1)}>
          目录加载失败，重试
        </button>}
        {!indexFailed && !items.length && <div className="mh-navigator-status" role="status">
          {hasIndex ? "暂无定位点" : "正在加载目录…"}
        </div>}
        <div id={listId} ref={list} className="mh-navigator-list" role="listbox" tabIndex={0} aria-label="对话定位点"
          aria-busy={!hasIndex && !indexFailed}
          aria-activedescendant={activeRendered ? `${listId}-${items[active]?.id}` : undefined}
          onKeyDown={inDirectory} onScroll={(event) => setFirstRow(Math.floor(event.currentTarget.scrollTop / itemHeight))}>
          <div style={{ height: items.length * itemHeight }} className="mh-navigator-items">
            {items.slice(start, end).map((item, offset) => {
              const index = start + offset;
              return <div key={item.id} id={`${listId}-${item.id}`} role="option" aria-selected={index === current}
                aria-posinset={index + 1} aria-setsize={items.length} data-active={index === active || undefined}
                className="mh-navigator-option" style={{ top: index * itemHeight, height: itemHeight }}
                onClick={() => { setActive(index); onJump(item.id); }}>
                <span>{roomMilestoneLabels[item.kind]}</span><strong title={milestoneText(item)}>{milestoneText(item)}</strong>
              </div>;
            })}
          </div>
        </div>
      </>}
    </div>}
  </nav>;
});
