import { useCallback, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RoomEvent } from "../shared/types.js";

export type TimelineEntry = RoomEvent | RoomEvent[];
type Position = { eventId: number; offset: number; beyondHistory?: boolean; reveal?: boolean } | undefined;
type Range = { start: number; end: number };

const estimatedHeight = 84;
const initialRows = 48;
const maxRows = 96;
const overscan = 480;
const tailThreshold = 64;
const positions = new Map<string, NonNullable<Position>>();
export const timelinePosition = (roomId: string) => positions.get(roomId);

export function timelineEntryId(entry: TimelineEntry): number {
  return Array.isArray(entry) ? entry[0]!.id : entry.id;
}

function remember(roomId: string, position: Position) {
  positions.delete(roomId);
  if (!position) return;
  positions.set(roomId, position);
  if (positions.size > 100) positions.delete(positions.keys().next().value!);
}

function firstGreater(values: readonly number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle]! <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function historyTop(view: HTMLElement, history: HTMLElement) {
  return view.scrollTop + history.getBoundingClientRect().top - view.getBoundingClientRect().top;
}

export function useTimelineWindow(roomId: string, display: string, entries: TimelineEntry[], target?: RoomEvent, navigation?: object) {
  const view = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const initial = useRef(timelinePosition(roomId)).current;
  const mounted = useRef(false);
  // An absent position follows the tail. Otherwise the offset is relative to the top of the event row.
  const position = useRef<Position>(initial);
  const shownTarget = useRef<object | undefined>(undefined);
  const appliedScroll = useRef<number | undefined>(undefined);
  const glide = useRef<{ destination: number; frame: number } | undefined>(undefined);
  const heights = useMemo(() => new Map<number, number>(), [display]);
  const [revision, setRevision] = useState(0);
  const [showLatest, setShowLatest] = useState(false);
  const [readingEventId, setReadingEventId] = useState(target?.id ?? initial?.eventId);
  const { ids, byEvent } = useMemo(() => {
    const byEvent = new Map<number, number>();
    const ids = entries.map((entry, index) => {
      if (Array.isArray(entry)) for (const event of entry) byEvent.set(event.id, index);
      else byEvent.set(entry.id, index);
      return timelineEntryId(entry);
    });
    return { ids, byEvent };
  }, [entries]);
  const offsets = useMemo(() => {
    const result = [0];
    for (const id of ids) result.push(result.at(-1)! + (heights.get(id) ?? estimatedHeight));
    return result;
  }, [ids, heights, revision]);
  const indexFor = useCallback((eventId: number) => byEvent.get(eventId) ??
    Math.min(ids.length - 1, firstGreater(ids, eventId)), [byEvent, ids]);
  const request = target && (navigation ?? target);
  const requestedTarget = request === shownTarget.current ? undefined : target;
  const anchorId = requestedTarget?.id ?? position.current?.eventId;
  const anchorIndex = anchorId === undefined ? ids.length - 1 : indexFor(anchorId);
  const start = Math.max(0, Math.min(anchorIndex - (anchorId === undefined ? initialRows - 1 : initialRows / 2), ids.length - initialRows));
  const [windowState, setWindow] = useState<{ ids: number[]; range: Range }>();
  const range = windowState?.ids === ids ? windowState.range : { start, end: Math.min(start + initialRows, ids.length) };

  function save(next: Position) {
    position.current = next;
    remember(roomId, next);
  }

  const updateWindow = useCallback((element: HTMLElement, relative: number) => {
    const clamped = Math.max(0, Math.min(relative, Math.max(0, offsets.at(-1)! - element.clientHeight)));
    const first = Math.max(0, Math.min(ids.length - 1, firstGreater(offsets, clamped - overscan) - 1));
    const end = Math.min(ids.length, first + maxRows, firstGreater(offsets, clamped + element.clientHeight + overscan));
    setWindow((previous) => {
      if (!previous && first === 0 && end === ids.length && end <= initialRows) return previous;
      if (previous?.ids === ids && previous.range.start === first && previous.range.end === end) return previous;
      return { ids, range: { start: first, end } };
    });
    setShowLatest(element.scrollHeight - element.scrollTop - element.clientHeight >= tailThreshold);
  }, [ids, offsets]);

  const readPosition = useCallback((element: HTMLElement, top: number): Position => {
    if (!ids.length) return;
    const relative = element.scrollTop - top;
    const index = Math.min(ids.length - 1, Math.max(0, firstGreater(offsets, relative) - 1));
    const eventId = ids[index]!;
    const reveal = target?.id === eventId || position.current?.reveal && position.current.eventId === eventId;
    return { eventId, offset: relative - offsets[index]!, beyondHistory: relative >= offsets.at(-1)!, reveal };
  }, [ids, offsets, target?.id]);

  const setScroll = useCallback((element: HTMLElement, top: number) => {
    const clamped = Math.max(0, Math.min(top, element.scrollHeight - element.clientHeight));
    // 换页时浏览器可能已将 scrollTop 截到新边界，对应的 scroll 事件不能再触发翻页。
    if (Math.abs(clamped - element.scrollTop) >= 1) element.scrollTop = clamped;
    appliedScroll.current = element.scrollTop;
  }, []);

  const stopGlide = useCallback(() => {
    if (glide.current) cancelAnimationFrame(glide.current.frame);
    glide.current = undefined;
  }, []);

  const applyScroll = useCallback((element: HTMLElement, top: number) => {
    if (glide.current) glide.current.destination = top;
    else setScroll(element, top);
  }, [setScroll]);

  const glideToAnchor = useCallback((element: HTMLElement, previousTop: number) => {
    const destination = element.scrollTop;
    // Once a distant row is mounted, animate only the final visible stretch.
    const distance = Math.min(160, element.clientHeight / 3);
    const delta = Math.max(-distance, Math.min(distance, previousTop - destination));
    if (Math.abs(delta) < 2 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const start = performance.now();
    const motion = { destination, frame: 0 };
    glide.current = motion;
    const step = (now: number) => {
      const remaining = Math.max(0, 1 - (now - start) / 150);
      setScroll(element, motion.destination + delta * remaining ** 3);
      if (remaining > 0) motion.frame = requestAnimationFrame(step);
      else glide.current = undefined;
    };
    step(start);
  }, [setScroll]);

  function trackScroll(element: HTMLDivElement): boolean {
    if (!history.current || Math.abs(element.scrollTop - (appliedScroll.current ?? -1)) < 1) return false;
    stopGlide();
    appliedScroll.current = undefined;
    const top = historyTop(element, history.current);
    const nearTail = element.scrollHeight - element.scrollTop - element.clientHeight < tailThreshold;
    const next = nearTail ? undefined : readPosition(element, top);
    save(next);
    setReadingEventId(next?.eventId);
    updateWindow(element, nearTail ? offsets.at(-1)! - element.clientHeight : element.scrollTop - top);
    return true;
  }

  function holdPosition() {
    if (view.current && history.current) save(readPosition(view.current, historyTop(view.current, history.current)));
  }

  function jumpToLatest() {
    stopGlide();
    save(undefined);
    setReadingEventId(undefined);
    const element = view.current;
    if (!element || !history.current) return;
    applyScroll(element, element.scrollHeight);
    updateWindow(element, offsets.at(-1)! - element.clientHeight);
  }

  const restore = useCallback(() => {
    const element = view.current;
    if (!element || !history.current) return;
    const top = historyTop(element, history.current);
    let logicalRelative = offsets.at(-1)! - element.clientHeight;
    if (!target) shownTarget.current = undefined;
    if (target && shownTarget.current !== request) {
      const article = document.getElementById(`event-${target.id}`);
      if (article && element.contains(article)) {
        const previousTop = element.scrollTop;
        const bounds = article.getBoundingClientRect();
        applyScroll(element, element.scrollTop + bounds.top - element.getBoundingClientRect().top - Math.max(12, (element.clientHeight - bounds.height) / 3));
        if (!navigation) article.focus({ preventScroll: true });
        const row = article.closest<HTMLElement>("[data-timeline-row]");
        const next = row ? { eventId: target.id, offset: element.getBoundingClientRect().top - row.getBoundingClientRect().top, reveal: true }
          : readPosition(element, top);
        position.current = next;
        remember(roomId, next);
        shownTarget.current = request;
        setReadingEventId(target.id);
        logicalRelative = next ? (offsets[indexFor(next.eventId)] ?? 0) + next.offset : element.scrollTop - top;
        // 新房间没有旧画面可供滚动，首次挂载直接停在原文。同房导航保留动效。
        if (navigation && mounted.current) glideToAnchor(element, previousTop);
      } else {
        logicalRelative = offsets[indexFor(target.id)] ?? 0;
        applyScroll(element, top + logicalRelative);
      }
    } else if (position.current && ids.length) {
      const { eventId, offset, beyondHistory } = position.current;
      const index = indexFor(eventId);
      // A folded row may now be shorter than the offset captured while it was expanded.
      const row = history.current.querySelector<HTMLElement>(`[data-timeline-row="${ids[index]}"]`);
      const rect = row?.getBoundingClientRect();
      const height = rect?.height ?? offsets[index + 1]! - offsets[index]!;
      const distance = beyondHistory ? offset : Math.min(offset, height - 1);
      // ResizeObserver 首次测量前，长行内的真实偏移可能超过整屏估算值。
      // 物理滚动仍按原文恢复，虚拟窗口的估算坐标须留在锚点行，避免来回卸载。
      logicalRelative = Math.min(offsets[index]! + distance, offsets[index + 1]! - 1);
      applyScroll(element, rect ? element.scrollTop + rect.top - element.getBoundingClientRect().top + distance : top + logicalRelative);
    } else if (!position.current) {
      const applied = appliedScroll.current;
      const pendingNativeScroll = applied !== undefined &&
        element.scrollTop < applied - 1 &&
        element.scrollHeight - element.scrollTop - element.clientHeight >= tailThreshold;
      // 原生 scroll 事件尚未到达时，保留已经发生的上滚，避免 restore 拉回尾部。
      if (!pendingNativeScroll) applyScroll(element, element.scrollHeight);
    }
    updateWindow(element, logicalRelative);
  }, [applyScroll, glideToAnchor, ids, indexFor, navigation, offsets, readPosition, request, roomId, target, updateWindow]);

  useLayoutEffect(() => stopGlide, [request, stopGlide]);
  useLayoutEffect(restore, [restore, range.start, range.end]);
  useLayoutEffect(() => { mounted.current = true; }, []);
  // 窗口换行时只更新恢复逻辑。反复注册会触发首测，抢在 scroll 事件前把用户拉回旧位置。
  const restoreOnResize = useEffectEvent(restore);
  useLayoutEffect(() => {
    if (!view.current || !content.current) return;
    const observer = new ResizeObserver(restoreOnResize);
    observer.observe(view.current);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const observer = new ResizeObserver((changed) => {
      let resized = false;
      for (const { target, borderBoxSize } of changed) {
        const id = Number((target as HTMLElement).dataset.timelineRow);
        const height = borderBoxSize[0]!.blockSize;
        if (height === heights.get(id)) continue;
        heights.set(id, height);
        resized = true;
      }
      if (resized) setRevision((value) => value + 1);
    });
    for (const row of history.current!.querySelectorAll("[data-timeline-row]")) {
      observer.observe(row, { box: "border-box" });
    }
    return () => observer.disconnect();
  }, [ids, heights, range.start, range.end]);

  return {
    view, content, history, range, trackScroll, holdPosition, jumpToLatest, showLatest, readingEventId,
    before: offsets[range.start]!,
    after: offsets.at(-1)! - offsets[range.end]!,
    restoreEventId: initial?.eventId,
  };
}
