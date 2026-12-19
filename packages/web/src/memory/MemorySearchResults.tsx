import { ArrowUpRight } from "lucide-react";
import type { KnowledgeDoc, MemorySectionSelector, ScopedMemoryHit } from "@myharness/shared";
import { dateFormat, pageSize, scopeLabels, type MemoryListing, type Removal } from "./MemoryShared.js";

interface MemorySearchResultsProps {
  list?: MemoryListing;
  searched: string;
  busy: boolean;
  detailPending: boolean;
  opening?: number;
  offset: number;
  roomNames: Map<string, string>;
  onReadSection(selector: MemorySectionSelector): void;
  onViewSource(hit: ScopedMemoryHit): void;
  onRestore(docId: string): void;
  onResync(docId: string): void;
  onRemove(removal: Removal): void;
  onPage(offset: number): void;
}

const managedProfileDoc = (docId?: string) => docId?.startsWith("memory-profile:");

export function MemorySearchResults({ list, searched, busy, detailPending, opening, offset, roomNames,
  onReadSection, onViewSource, onRestore, onResync, onRemove, onPage }: MemorySearchResultsProps) {
  const page = list?.page;
  const size = page ? "docs" in page ? page.docs.length : page.hits.length : 0;
  return <>
    {!list ? <p className="mh-memory-status" role="status">{searched ? "正在搜索…" : "正在读取目录…"}</p>
      : list.error ? <p className="mh-dialog-error" role="alert">{list.error}</p>
      : !size ? <p className="mh-memory-status" role="status">{searched ? `未找到与「${searched}」相关的记录。` : "此范围暂无知识文档。"}</p>
      : page && "docs" in page ? <MemoryDocList docs={page.docs} busy={busy} detailPending={detailPending}
        onReadSection={onReadSection} onRestore={onRestore} onResync={onResync} onRemove={onRemove} />
      : page && "hits" in page && <MemoryHitList hits={page.hits} busy={busy} detailPending={detailPending}
        opening={opening} roomNames={roomNames} onReadSection={onReadSection} onViewSource={onViewSource} onRemove={onRemove} />}
    {(offset > 0 || size === pageSize) && <div className="mh-memory-actions mh-memory-pages">
      <button type="button" className="button secondary" disabled={busy || !list || offset === 0}
        onClick={() => onPage(Math.max(0, offset - pageSize))}>上一页</button>
      <button type="button" className="button secondary" disabled={busy || !list || size < pageSize}
        onClick={() => onPage(offset + pageSize)}>下一页</button>
    </div>}
  </>;
}

function MemoryDocList({ docs, busy, detailPending, onReadSection, onRestore, onResync, onRemove }: {
  docs: KnowledgeDoc[];
  busy: boolean;
  detailPending: boolean;
  onReadSection(selector: MemorySectionSelector): void;
  onRestore(docId: string): void;
  onResync(docId: string): void;
  onRemove(removal: Removal): void;
}) {
  return <ul className="mh-memory-results" aria-label="知识文档目录">
    {docs.map((doc) => <li key={doc.docId}>
      <div className="mh-memory-result-heading"><strong>{doc.title}</strong>{doc.archivedAt && <small>已归档</small>}
        <time dateTime={new Date(doc.updatedAt).toISOString()}>{dateFormat.format(doc.updatedAt)}</time></div>
      {doc.summary && <p>{doc.summary}</p>}
      {doc.sourcePath && <code className="mh-memory-source-path">{doc.sourcePath}</code>}
      {doc.tags.length > 0 && <div className="mh-memory-tags">{doc.tags.map((tag) => <span key={tag}>{tag}</span>)}</div>}
      <div className="mh-memory-result-footer">
        <span>{scopeLabels[doc.scope]} · {doc.sectionCount} 节</span>
        <div className="mh-memory-actions">
          <button type="button" className="button secondary" disabled={busy || detailPending}
            onClick={() => onReadSection({ docId: doc.docId })}>查看章节</button>
          {doc.archivedAt ? <button type="button" className="button secondary" disabled={busy}
            onClick={() => onRestore(doc.docId)}>恢复资料</button> : !managedProfileDoc(doc.docId) && <>
            {doc.sourcePath && <button type="button" className="button secondary" disabled={busy} onClick={() => onResync(doc.docId)}>重新同步</button>}
            <button type="button" className="button secondary" disabled={busy}
              onClick={() => onRemove({ kind: "doc", id: doc.docId, title: doc.title })}>删除文档</button>
          </>}
        </div>
      </div>
    </li>)}
  </ul>;
}

function MemoryHitList({ hits, busy, detailPending, opening, roomNames, onReadSection, onViewSource, onRemove }: {
  hits: ScopedMemoryHit[];
  busy: boolean;
  detailPending: boolean;
  opening?: number;
  roomNames: Map<string, string>;
  onReadSection(selector: MemorySectionSelector): void;
  onViewSource(hit: ScopedMemoryHit): void;
  onRemove(removal: Removal): void;
}) {
  return <ul className="mh-memory-results" aria-label="记忆搜索结果">
    {hits.map((hit) => <li key={hit.id}>
      <div className="mh-memory-result-heading"><strong>{hit.title}</strong><time dateTime={new Date(hit.createdAt).toISOString()}>{dateFormat.format(hit.createdAt)}</time></div>
      {hit.sectionPath && <p className="mh-memory-status">{hit.sectionPath}</p>}
      {hit.snippet && <p>{hit.snippet}</p>}
      <div className="mh-memory-result-footer">
        <span>{scopeLabels[hit.scope]}{hit.roomId && roomNames.get(hit.roomId) ? " · " + roomNames.get(hit.roomId) : ""}</span>
        <div className="mh-memory-actions">
          {hit.sourceEventId !== undefined && <button type="button" className="button secondary" disabled={busy || opening !== undefined}
            aria-label={`查看原话 ${hit.title}`} onClick={() => onViewSource(hit)}>
            {opening === hit.id ? "打开中…" : "查看原话"} <ArrowUpRight size={14} aria-hidden="true" />
          </button>}
          <button type="button" className="button secondary" disabled={busy || detailPending}
            onClick={() => onReadSection({ itemId: hit.id })}>阅读片段</button>
          {!managedProfileDoc(hit.docId) && <button type="button" className="button secondary" disabled={busy}
            onClick={() => onRemove({ kind: "item", id: hit.id, title: hit.title })}>删除条目</button>}
        </div>
      </div>
    </li>)}
  </ul>;
}
