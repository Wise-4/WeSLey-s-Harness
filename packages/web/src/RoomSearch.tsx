import { useEffect, useState } from "react";
import type { RoomSearchHit, RoomSearchPage } from "@myharness/shared";
import { api, errorText, workspacePath } from "./api.js";

export function RoomSearch({ workspaceId, onSelect }: { workspaceId: string; onSelect(hit: RoomSearchHit): void }) {
  const [input, setInput] = useState("");
  const [request, setRequest] = useState<{ beforeId?: number }>();
  const [result, setResult] = useState<RoomSearchPage>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const query = input.trim();

  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ query });
    const beforeId = request?.beforeId;
    if (beforeId !== undefined) params.set("beforeId", String(beforeId));
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError("");
      void api<RoomSearchPage>(workspacePath(workspaceId) + "/room-search?" + params, { signal: controller.signal })
        .then((page) => {
          if (controller.signal.aborted) return;
          setResult((prior) => beforeId === undefined ? page : { ...page, hits: [...(prior?.hits ?? []), ...page.hits] });
        })
        .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorText(failure)); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, beforeId === undefined ? 180 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, request, workspaceId]);

  return <div className="harness-room-search">
    <input type="search" aria-label="输入房名或消息关键词" placeholder="输入房名或消息关键词" autoFocus maxLength={128} value={input}
      onChange={({ target }) => {
        if (target.value.trim() !== query) {
          setRequest(undefined);
          setResult(undefined);
          setError("");
          setLoading(false);
        }
        setInput(target.value);
      }} />
    <div className="harness-inbox">
      {error && <p className="harness-sidebar-empty" role="alert">{error} <button type="button" className="button secondary"
        onClick={() => setRequest({ beforeId: request?.beforeId })}>重试</button></p>}
      {loading && <p className="harness-sidebar-empty" role="status">搜索中…</p>}
      {result && !result.hits.length && <p className="harness-sidebar-empty" role="status">没有匹配的房间或消息。</p>}
      <ul className="harness-room-list">
        {result?.hits.map((hit) => <li key={hit.eventId ?? hit.roomId} className="harness-room-row">
          <button type="button" className="harness-room-link harness-search-hit" onClick={() => onSelect(hit)}>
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
