import { Plus, Search, Upload, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { KnowledgeDoc, KnowledgeImportResult, MemoryScope, MemoryScopeFilter, MemorySectionResult, MemorySectionSelector, ScopedMemoryHit } from "@myharness/shared";
import { api, errorText } from "../shared/api.js";
import type { MemoryHit, RoomSummary, Workspace } from "../shared/types.js";
import { KnowledgeInput } from "./MemoryKnowledge.js";
import { MemoryProfiles } from "./MemoryProfiles.js";
import { MemorySearchDetail } from "./MemorySearchDetail.js";
import { MemorySearchResults } from "./MemorySearchResults.js";
import { pageSize, scopeLabels, scopes, type MemoryListing, type MemoryPage, type Removal } from "./MemoryShared.js";

function formatImport(result: KnowledgeImportResult): string {
  return `新增 ${result.imported} · 更新 ${result.updated} · 未变 ${result.unchanged} · 清理 ${result.deleted}`;
}

type Notice = { text: string; error?: boolean };
type MemoryContext = { workspaceId: string; roomId?: string };

function useMemoryDetail({ context, onOpen, setNotice }: {
  context: MemoryContext;
  onOpen(hit: MemoryHit, signal: AbortSignal): Promise<void>;
  setNotice(notice: Notice | undefined): void;
}) {
  const detailPanel = useRef<HTMLElement>(null);
  const sourceRequest = useRef<AbortController | undefined>(undefined);
  const detailRequest = useRef<AbortController | undefined>(undefined);
  const [detail, setDetail] = useState<MemorySectionResult>();
  const [detailPending, setDetailPending] = useState(false);
  const [opening, setOpening] = useState<number>();

  useLayoutEffect(() => {
    if (!detail || detailPending) return;
    detailPanel.current?.focus({ preventScroll: true });
    detailPanel.current?.scrollIntoView({ block: "nearest" });
  }, [detail, detailPending]);

  function closeDetail() {
    detailRequest.current?.abort();
    setDetail(undefined);
    setDetailPending(false);
  }

  async function viewSource(hit: ScopedMemoryHit) {
    sourceRequest.current?.abort();
    const request = new AbortController();
    sourceRequest.current = request;
    setOpening(hit.id);
    setNotice(undefined);
    try {
      await onOpen(hit, request.signal);
    } catch (error) {
      if (!request.signal.aborted) setNotice({ text: errorText(error), error: true });
    } finally {
      if (!request.signal.aborted) setOpening(undefined);
    }
  }

  async function readSection(selector: MemorySectionSelector) {
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    setDetailPending(true);
    setNotice(undefined);
    const params = new URLSearchParams({ ...context });
    if (selector.itemId !== undefined) params.set("itemId", String(selector.itemId));
    if (selector.docId) params.set("docId", selector.docId);
    try {
      const response = await api<MemorySectionResult>(`/memory/section?${params}`, { signal: controller.signal });
      if (!controller.signal.aborted) setDetail(response);
    } catch (error) {
      if (!controller.signal.aborted) setNotice({ text: errorText(error), error: true });
    } finally {
      if (!controller.signal.aborted) setDetailPending(false);
    }
  }

  function abort() {
    sourceRequest.current?.abort();
    detailRequest.current?.abort();
  }

  return { detail, detailPending, opening, detailPanel, closeDetail, viewSource, readSection, abort };
}

function useMemoryMutations({ context, workspaceId, roomId, setNotice, refreshList, closeDetail, onSaved }: {
  context: MemoryContext;
  workspaceId: string;
  roomId?: string;
  setNotice(notice: Notice | undefined): void;
  refreshList(): void;
  closeDetail(): void;
  onSaved(target: MemoryScope): void;
}) {
  const actionRequest = useRef<AbortController | undefined>(undefined);
  const [entry, setEntry] = useState<"note" | "import">();
  const [removal, setRemoval] = useState<Removal>();
  const [busy, setBusy] = useState(false);

  async function mutate(action: (signal: AbortSignal) => Promise<string>) {
    if (actionRequest.current) return;
    const controller = new AbortController();
    actionRequest.current = controller;
    setBusy(true);
    setNotice(undefined);
    try {
      const text = await action(controller.signal);
      if (controller.signal.aborted) return;
      setNotice({ text });
      setRemoval(undefined);
      closeDetail();
      refreshList();
    } catch (error) {
      if (!controller.signal.aborted) setNotice({ text: errorText(error), error: true });
    } finally {
      actionRequest.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function saveEntry(target: MemoryScope, form: { title: string; text: string; path: string; tags: string[] }) {
    void mutate(async (signal) => {
      const ownership = { scope: target, ...(target !== "global" && { workspaceId }),
        ...(target === "room" && { roomId }) };
      const text = entry === "note"
        ? await api<KnowledgeDoc>("/memory/notes", { body: { ...ownership, title: form.title, text: form.text, tags: form.tags }, signal })
          .then(() => "笔记已保存。")
        : formatImport(await api<KnowledgeImportResult>("/memory/import-path", { body: { ...ownership, path: form.path, tags: form.tags }, signal }));
      if (!signal.aborted) {
        setEntry(undefined);
        onSaved(target);
      }
      return text;
    });
  }

  function resync(docId: string) {
    void mutate(async (signal) => formatImport(await api<KnowledgeImportResult>(
      `/memory/docs/${encodeURIComponent(docId)}/resync?${new URLSearchParams(context)}`, { method: "POST", signal })));
  }

  function restoreDoc(docId: string) {
    void mutate(async (signal) => {
      await api(`/memory/docs/${encodeURIComponent(docId)}/restore?${new URLSearchParams(context)}`, { method: "POST", signal });
      return "资料已恢复到默认目录。";
    });
  }

  function confirmRemoval() {
    if (!removal) return;
    const type = removal.kind === "doc" ? "docs" : "items";
    void mutate(async (signal) => {
      await api(`/memory/${type}/${encodeURIComponent(removal.id)}?${new URLSearchParams(context)}`, { method: "DELETE", signal });
      return removal.kind === "doc" ? "文档及章节已删除。" : "记忆条目已删除。";
    });
  }

  function abort() {
    actionRequest.current?.abort();
  }

  return { entry, setEntry, removal, setRemoval, busy, saveEntry, resync, restoreDoc, confirmRemoval, abort };
}

export function MemorySearch({ workspace, rooms, roomId, onClose, onOpen }: {
  workspace: Workspace;
  rooms: RoomSummary[];
  roomId?: string;
  onClose(): void;
  onOpen(hit: MemoryHit, signal: AbortSignal): Promise<void>;
}) {
  const titleId = useId();
  const viewId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const tabButtons = useRef<Array<HTMLButtonElement | null>>([]);
  const [scope, setScope] = useState<MemoryScopeFilter>("workspace");
  const [archiveView, setArchiveView] = useState(false);
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState("");
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [listing, setListing] = useState<MemoryListing>();
  const [notice, setNotice] = useState<Notice>();
  const roomNames = new Map(rooms.map(({ id, title }) => [id, title]));
  const context = { workspaceId: workspace.id, ...(roomId && { roomId }) };
  const params = new URLSearchParams({ ...context, scope, archive: archiveView ? "archived" : "active",
    limit: String(pageSize), offset: String(offset), ...(searched && { query: searched }) });
  const listPath = `/memory?${params}`;
  const listKey = `${listPath}&revision=${revision}`;
  const list = listing?.key === listKey ? listing : undefined;

  function refreshList() {
    setRevision((value) => value + 1);
  }

  const { detail, detailPending, opening, detailPanel, closeDetail, viewSource, readSection, abort: abortDetail } =
    useMemoryDetail({ context, onOpen, setNotice });
  const { entry, setEntry, removal, setRemoval, busy, saveEntry, resync, restoreDoc, confirmRemoval, abort: abortMutations } =
    useMemoryMutations({ context, workspaceId: workspace.id, roomId, setNotice, refreshList, closeDetail,
      onSaved: (target) => { setScope(target); setOffset(0); setQuery(""); setSearched(""); } });

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    input.current?.focus();
    return () => {
      abortDetail();
      abortMutations();
      modal.close();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void api<MemoryPage>(listPath, { signal: controller.signal }).then((page) => {
      if (!controller.signal.aborted) setListing({ key: listKey, page });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setListing({ key: listKey, error: errorText(error) });
    });
    return () => controller.abort();
  }, [listKey, listPath]);

  function selectScope(value: MemoryScopeFilter) {
    setScope(value);
    setOffset(0);
    setEntry(undefined);
    setRemoval(undefined);
    setNotice(undefined);
    closeDetail();
  }

  function tabKeys(event: KeyboardEvent<HTMLButtonElement>, current: number) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const available = scopes.map((value, index) => value !== "room" || roomId ? index : -1).filter((index) => index >= 0);
    const index = available.indexOf(current);
    const next = event.key === "Home" ? available[0] : event.key === "End" ? available.at(-1)
      : available[(index + (event.key === "ArrowRight" ? 1 : -1) + available.length) % available.length];
    if (next !== undefined) {
      selectScope(scopes[next]!);
      tabButtons.current[next]?.focus();
    }
  }

  return <dialog className="mh-dialog mh-memory-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    <header className="mh-dialog-head">
      <div><h2 id={titleId}>项目知识与记忆</h2><p>{workspace.name}{roomId && roomNames.get(roomId) ? " · " + roomNames.get(roomId) : ""}</p></div>
      <button type="button" className="icon-button" aria-label="关闭项目记忆" onClick={onClose} disabled={busy}><X size={18} aria-hidden="true" /></button>
    </header>
    <div className="mh-memory-body">
      <MemoryProfiles workspaceId={workspace.id} onSaved={refreshList} />
      <div className="mh-memory-tabs" role="tablist" aria-label="记忆范围">
        {scopes.map((item, index) => <button key={item} type="button" role="tab" id={`${viewId}-${item}`}
          aria-selected={scope === item} aria-controls={viewId} tabIndex={scope === item ? 0 : -1}
          disabled={busy || item === "room" && !roomId} onClick={() => selectScope(item)}
          onKeyDown={(event) => tabKeys(event, index)} ref={(element) => { tabButtons.current[index] = element; }}>
          {scopeLabels[item]}
        </button>)}
      </div>
      <form className="mh-memory-form" role="search" aria-label="搜索项目记忆" onSubmit={(event) => {
        event.preventDefault();
        setSearched(query.trim());
        setOffset(0);
        setRevision((value) => value + 1);
        setNotice(undefined);
        closeDetail();
      }}>
        <input className="field" ref={input} aria-label="搜索词" type="search" value={query} placeholder="例如 熔断、exportEmptySheet"
          onChange={(event) => setQuery(event.currentTarget.value)} disabled={busy} />
        <button type="submit" className="button secondary" disabled={busy || opening !== undefined}><Search size={15} aria-hidden="true" /> 搜索</button>
      </form>
      <div className="mh-memory-actions">
        <button type="button" className="button secondary" disabled={busy}
          onClick={() => { setNotice(undefined); setEntry(entry === "note" ? undefined : "note"); }}>
          <Plus size={14} aria-hidden="true" /> 新增笔记
        </button>
        <button type="button" className="button secondary" disabled={busy}
          onClick={() => { setNotice(undefined); setEntry(entry === "import" ? undefined : "import"); }}>
          <Upload size={14} aria-hidden="true" /> 导入本机文档
        </button>
        {searched && <button type="button" className="button secondary" disabled={busy} onClick={() => {
          setQuery(""); setSearched(""); setOffset(0); closeDetail();
        }}>查看目录</button>}
        <button type="button" className="button secondary" aria-pressed={archiveView} disabled={busy}
          onClick={() => { setArchiveView(!archiveView); setOffset(0); setSearched(""); setQuery(""); closeDetail(); }}>
          {archiveView ? "返回在用资料" : "已归档资料"}
        </button>
      </div>
      {entry && <KnowledgeInput key={`${entry}:${scope}`} kind={entry} scope={scope} roomId={roomId} workspace={workspace}
        busy={busy} onSubmit={saveEntry} onClose={() => setEntry(undefined)} />}
      {notice && <p className={notice.error ? "mh-dialog-error" : "mh-memory-status"}
        role={notice.error ? "alert" : "status"}>{notice.text}</p>}
      {removal && <section className="mh-memory-removal" aria-label="删除确认">
        <p>删除「{removal.title}」{removal.kind === "doc" ? "及全部章节" : "的此条记忆"}？</p>
        <button type="button" className="button secondary" disabled={busy} onClick={() => setRemoval(undefined)}>取消</button>
        <button type="button" className="button danger" disabled={busy} onClick={confirmRemoval}>确认删除</button>
      </section>}
      <section id={viewId} role="tabpanel" aria-labelledby={`${viewId}-${scope}`}>
        <MemorySearchResults list={list} searched={searched} busy={busy} detailPending={detailPending}
          opening={opening} offset={offset} roomNames={roomNames}
          onReadSection={(selector) => { void readSection(selector); }}
          onViewSource={(hit) => { void viewSource(hit); }}
          onRestore={restoreDoc} onResync={resync} onRemove={(value) => setRemoval(value)}
          onPage={(nextOffset) => { closeDetail(); setOffset(nextOffset); }} />
      </section>
      {(detailPending || detail) && <MemorySearchDetail detail={detail} detailPending={detailPending} busy={busy}
        panelRef={detailPanel} onClose={closeDetail} onReadSection={(selector) => { void readSection(selector); }} />}
    </div>
  </dialog>;
}
