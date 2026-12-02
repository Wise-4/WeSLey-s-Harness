import { ArrowUpRight, Link2, Search, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { api, errorText } from "./api.js";
import type { MemoryHit, RoomEvent, RoomSummary, Workspace } from "./types.js";
import "./memory.css";

const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

export function memorySources(event: RoomEvent): MemoryHit[] {
  if (event.kind !== "agent_message") return [];
  const sources = (event.payload as { memorySources?: MemoryHit[] } | undefined)?.memorySources;
  return Array.isArray(sources) ? sources : [];
}

export function MemorySourceBadges({ hits, onOpen }: { hits: MemoryHit[]; onOpen(hit: MemoryHit): void }) {
  const sources = [...new Map(hits.filter(({ sourceEventId }) => sourceEventId !== undefined).map((hit) => [hit.sourceEventId, hit])).values()];
  if (!sources.length) return null;
  return <ul className="mh-memory-badges" aria-label="记忆来源">
    {sources.map((hit) => <li key={hit.sourceEventId}>
      <button type="button" className="mh-memory-badge" aria-label={`查看原话 ${hit.title}`} title={`查看原话 · ${hit.title}`} onClick={() => onOpen(hit)}>
        <Link2 size={13} aria-hidden="true" /> <span>{hit.title}</span>
      </button>
    </li>)}
  </ul>;
}

export function MemorySearch({ workspace, rooms, onClose, onOpen }: {
  workspace: Workspace;
  rooms: RoomSummary[];
  onClose(): void;
  onOpen(hit: MemoryHit, signal: AbortSignal): Promise<void>;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const searchRequest = useRef<AbortController | undefined>(undefined);
  const sourceRequest = useRef<AbortController | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState("");
  const [results, setResults] = useState<MemoryHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [opening, setOpening] = useState<number>();
  const [searchError, setSearchError] = useState("");
  const [sourceError, setSourceError] = useState("");
  const roomNames = new Map(rooms.map(({ id, title }) => [id, title]));

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    input.current?.focus();
    return () => {
      searchRequest.current?.abort();
      sourceRequest.current?.abort();
      modal.close();
    };
  }, []);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const term = query.trim();
    if (!term) return;
    searchRequest.current?.abort();
    const request = new AbortController();
    searchRequest.current = request;
    setSearching(true);
    setSearchError("");
    setSourceError("");
    setSearched(term);
    setResults([]);
    const path = `/workspaces/${encodeURIComponent(workspace.id)}/memory?${new URLSearchParams({ query: term })}`;
    void api<MemoryHit[]>(path, { signal: request.signal }).then((hits) => {
      if (!request.signal.aborted) setResults(hits);
    }).catch((error: unknown) => {
      if (!request.signal.aborted) setSearchError(errorText(error));
    }).finally(() => {
      if (!request.signal.aborted) setSearching(false);
    });
  }

  async function open(hit: MemoryHit) {
    const request = new AbortController();
    sourceRequest.current = request;
    setOpening(hit.id);
    setSourceError("");
    try {
      await onOpen(hit, request.signal);
    } catch (error) {
      if (!request.signal.aborted) setSourceError(errorText(error));
    } finally {
      if (!request.signal.aborted) setOpening(undefined);
    }
  }

  return <dialog className="harness-dialog mh-memory-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="harness-dialog-head">
      <div><h2 id={titleId}>项目记忆</h2><p>{workspace.name}</p></div>
      <button type="button" className="icon-button" aria-label="关闭项目记忆" onClick={onClose}><X size={18} aria-hidden="true" /></button>
    </header>
    <div className="mh-memory-body">
      <form className="mh-memory-form" role="search" aria-label="搜索项目记忆" onSubmit={search}>
        <input className="field" ref={input} aria-label="搜索词" type="search" value={query} placeholder="例如 空表"
          onChange={(event) => setQuery(event.currentTarget.value)} />
        <button type="submit" className="button primary" disabled={!query.trim() || opening !== undefined}><Search size={16} aria-hidden="true" /> 搜索</button>
      </form>
      {sourceError && <p className="harness-dialog-error" role="alert">{sourceError}</p>}
      {searchError ? <p className="harness-dialog-error" role="alert">{searchError}</p>
        : searching ? <p className="mh-memory-status" role="status">正在搜索…</p>
        : !searched ? <p className="mh-memory-status">搜索本工作区的方案、实验和结论。</p>
        : !results.length ? <p className="mh-memory-status" role="status">未找到与「{searched}」相关的记录。</p>
        : <ul className="mh-memory-results" aria-label="记忆搜索结果">
          {results.map((hit) => {
            const date = new Date(hit.createdAt);
            const room = hit.roomId && roomNames.get(hit.roomId);
            return <li key={hit.id}>
              <div className="mh-memory-result-heading"><strong>{hit.title}</strong><time dateTime={date.toISOString()}>{dateFormat.format(date)}</time></div>
              {hit.snippet && <p>{hit.snippet}</p>}
              <div className="mh-memory-result-footer">
                {room && <span>{room}</span>}
                {hit.sourceEventId === undefined ? <span className="mh-memory-unlinked">无关联原话</span> :
                  <button type="button" className="button secondary" aria-label={`查看原话 ${hit.title}`} disabled={opening !== undefined}
                    onClick={() => { void open(hit); }}>
                    {opening === hit.id ? "打开中…" : "查看原话"} <ArrowUpRight size={14} aria-hidden="true" />
                  </button>}
              </div>
            </li>;
          })}
        </ul>}
    </div>
  </dialog>;
}
