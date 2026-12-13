import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { RoomSearchHit, RoomSearchPage } from "@myharness/shared";
import { api, errorText, workspacePath } from "./api.js";
import type { RoomDetail } from "./types.js";
import { useHistoryLoader } from "./use-history-loader.js";

export type SearchSelection = RoomSearchHit & { opening?: RoomDetail };

export function RoomSearch({ workspaceId, currentRoomId, onSelect, onClose }: {
  workspaceId: string; currentRoomId?: string; onSelect(hit: SearchSelection): void; onClose(): void;
}) {
  const [input, setInput] = useState("");
  const [composing, setComposing] = useState(false);
  const [request, setRequest] = useState<{ beforeId?: number }>();
  const [result, setResult] = useState<RoomSearchPage>();
  const [error, setError] = useState<{ message: string; hit?: RoomSearchHit }>();
  const [loading, setLoading] = useState(false);
  const query = input.trim();
  const load = useHistoryLoader();
  const jumping = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => jumping.current?.abort(), [query, currentRoomId]);

  async function select(hit: RoomSearchHit) {
    jumping.current?.abort();
    if (hit.eventId === null || hit.roomId === currentRoomId) return onSelect(hit);
    const request = new AbortController();
    jumping.current = request;
    setError(undefined);
    try {
      // 搜索首屏只挂载原文和前后各两条，翻页和阅读锚点恢复使用较大窗口。
      const opening = await load(hit.roomId, hit.eventId, request.signal);
      // 拿到原文后一次完成切房，避免先挂载空房间再滚动定位。
      if (!request.signal.aborted) flushSync(() => onSelect({ ...hit, opening }));
    } catch (failure) {
      if (!request.signal.aborted) setError({ message: errorText(failure), hit });
    }
  }

  useEffect(() => {
    if (!query || composing) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ query });
    const beforeId = request?.beforeId;
    if (beforeId !== undefined) params.set("beforeId", String(beforeId));
    const search = () => {
      setLoading(true);
      setError(undefined);
      void api<RoomSearchPage>(workspacePath(workspaceId) + "/room-search?" + params, { signal: controller.signal })
        .then((page) => {
          if (controller.signal.aborted) return;
          setResult((prior) => beforeId === undefined ? page : { ...page, hits: [...(prior?.hits ?? []), ...page.hits] });
        })
        .catch((failure: unknown) => { if (!controller.signal.aborted) setError({ message: errorText(failure) }); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    };
    // 单字命中面广，给连续输入留一点时间。完整关键词、粘贴和翻页直接查本地索引。
    let timer: number | undefined;
    if (query.length === 1 && !beforeId) timer = window.setTimeout(search,80);
    else search();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, composing, request, workspaceId]);

  return <div className="harness-room-search" onKeyDown={event => {
    if (composing || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "Enter" && event.target instanceof HTMLInputElement && result?.hits[0]) {
      event.preventDefault();
      void select(result.hits[0]);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("input, .harness-search-hit")];
      const index = rows.indexOf(event.target as HTMLElement);
      if (index < 0) return;
      event.preventDefault();
      rows[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
    }
  }}>
    <input type="search" aria-label="输入房名或消息关键词" placeholder="输入房名或消息关键词" autoFocus maxLength={128} value={input}
      onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
      onChange={({ target }) => {
        if (target.value.trim() !== query) {
          setRequest(undefined);
          setResult(undefined);
          setError(undefined);
          setLoading(false);
        }
        setInput(target.value);
      }} />
    <div className="harness-inbox">
      {error && <p className="harness-sidebar-empty" role="alert">{error.message} <button type="button" className="button secondary"
        onClick={() => error.hit ? void select(error.hit) : setRequest({ beforeId: request?.beforeId })}>重试</button></p>}
      {loading && <p className="harness-sidebar-empty" role="status">搜索中…</p>}
      {result && !result.hits.length && <p className="harness-sidebar-empty" role="status">没有匹配的房间或消息。</p>}
      <ul className="harness-room-list">
        {result?.hits.map((hit) => <li key={hit.eventId ?? hit.roomId} className="harness-room-row">
          <button type="button" className="harness-room-link harness-search-hit" onClick={() => void select(hit)}>
            <strong>{hit.title}</strong>
            {(hit.snippet || hit.archivedAt != null) && <span>
              {hit.archivedAt != null && <small>已归档</small>}{hit.snippet}
            </span>}
          </button>
        </li>)}
      </ul>
      {result?.beforeId !== undefined && <button type="button" className="button secondary harness-search-more"
        disabled={loading} onClick={() => setRequest({ beforeId: result.beforeId })}>更多结果</button>}
    </div>
  </div>;
}
