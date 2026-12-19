import { X } from "lucide-react";
import type { Ref } from "react";
import type { MemorySectionResult, MemorySectionSelector } from "@myharness/shared";

export function MemorySearchDetail({ detail, detailPending, busy, panelRef, onClose, onReadSection }: {
  detail?: MemorySectionResult;
  detailPending: boolean;
  busy: boolean;
  panelRef: Ref<HTMLElement>;
  onClose(): void;
  onReadSection(selector: MemorySectionSelector): void;
}) {
  return <section className="mh-memory-detail" aria-label="知识内容" ref={panelRef} tabIndex={-1}>
    <div className="mh-memory-result-heading">
      <strong>{detail?.kind === "index" ? detail.doc.title : detail?.item.title ?? "正在读取…"}</strong>
      <button type="button" className="icon-button" aria-label="关闭知识内容" onClick={onClose}><X size={16} aria-hidden="true" /></button>
    </div>
    {detail?.kind === "index" ? <ul className="mh-memory-sections">
      {detail.sections.map((section) => <li key={section.sectionId}>
        <button type="button" className="button secondary" disabled={busy || detailPending}
          onClick={() => onReadSection({ itemId: section.sectionId })}>{section.sectionPath || section.title}</button>
        {section.summary && <p className="mh-memory-status">{section.summary}</p>}
      </li>)}
    </ul> : detail?.kind === "section" && <>
      {detail.item.sectionPath && <p className="mh-memory-status">{detail.item.sectionPath}</p>}
      <pre>{detail.text}</pre>
      {detail.item.docId && <button type="button" className="button secondary" disabled={busy || detailPending}
        onClick={() => onReadSection({ docId: detail.item.docId })}>返回章节目录</button>}
    </>}
    {detail?.truncated && <p className="mh-memory-status">返回内容已截断。可通过搜索定位其他切片。</p>}
  </section>;
}
