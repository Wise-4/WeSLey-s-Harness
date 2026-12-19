import { ArrowUpRight, Check, CircleHelp, Pencil, Quote, RefreshCw, Undo2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { MemoryCandidate, SemanticState } from "@myharness/shared";
import { api, ApiError, errorText } from "../shared/api.js";
import type { MemorySource, Workspace } from "../shared/types.js";
import { WorkExperience } from "./MemoryExperience.js";
import { MemoryProfiles } from "./MemoryProfiles.js";
import { dateFormat } from "./MemoryShared.js";

const semanticLabels: Record<SemanticState, string> = {
  standby: "本地语义检索按需启动",
  off: "语义检索未开启 · 使用全文检索", indexing: "语义索引构建中 · 仍可全文检索",
  ready: "语义检索已就绪", unavailable: "语义检索不可用 · 使用全文检索",
};

type CandidateAction = "accept" | "dismiss";

interface CandidatePage { candidates: MemoryCandidate[]; semantic: SemanticState }

interface MemoryReceipt { changed: boolean; roomId: string; updateEventId?: number }

function PendingMemory({ item, workspaceId, disabled, onOpen, onResolve }: {
  item: MemoryCandidate; workspaceId: string; disabled: boolean; onOpen(hit: MemorySource): void;
  onResolve(action: CandidateAction, content?: string): void;
}) {
  const [draft, setDraft] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const source = item.sourceEventId;
  const content = draft ?? item.content;
  const invalid = draft !== undefined && (/\p{Cc}/u.test(content.trim()) || new TextEncoder().encode(content.trim()).byteLength > 512);
  return <article className="mh-pending-memory">
    <div className="mh-candidate-label"><CircleHelp size={14}/>{item.target === "facts" ? "本项目" : "个人偏好"} · 待确认 · 暂未使用</div>
    {item.previous && <>
      <div className="mh-candidate-original">
        <small>原条目 · {item.previous.section}</small>
        <p>{item.previous.content}</p>
      </div>
      <small>更新建议 · 确认后替换原条目</small>
    </>}
    {draft === undefined ? <h4>{item.content}</h4> : <label>修正{item.target === "facts" ? "项目事实" : "个人偏好"}
      <textarea className="field" rows={3} value={draft} disabled={disabled} onChange={event => setDraft(event.target.value)} />
    </label>}
    {invalid && <p className="mh-dialog-error" role="alert">请使用单行文字，最长 512 字节。</p>}
    <button type="button" className="mh-memory-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <Quote size={13}/>{expanded ? "收起来源" : "为什么建议记住？"}
    </button>
    {expanded && <div className="mh-candidate-source">
      <p>{item.reason}</p>
      {source !== undefined && <button type="button" className="mh-memory-link" onClick={() => onOpen({
        workspaceId, roomId: item.roomId, sourceEventId: source,
      })}>查看原话 #{source}<ArrowUpRight size={13}/></button>}
      <time dateTime={new Date(item.createdAt).toISOString()}>{dateFormat.format(item.createdAt)}</time>
    </div>}
    <div className="mh-memory-actions">
      <button type="button" className="button primary" disabled={disabled || !content.trim() || invalid}
        onClick={() => onResolve("accept", draft?.trim())}><Check size={14}/>{item.previous ? "确认替换" : "确认记住"}</button>
      {draft === undefined
        ? <button type="button" className="button secondary" disabled={disabled} onClick={() => setDraft(item.content)}><Pencil size={13}/>改写</button>
        : <button type="button" className="button secondary" disabled={disabled} onClick={() => setDraft(undefined)}>取消改写</button>}
      <button type="button" className="mh-memory-link" disabled={disabled} onClick={() => onResolve("dismiss")}>忽略</button>
    </div>
  </article>;
}

export function MemoryWorkspace({ workspaceId, roomId, workspaces, archived, activityId, latestEventId, onOpen, candidateCount }: {
  workspaceId: string; roomId: string; workspaces?: Workspace[]; archived: boolean;
  activityId?: number; latestEventId?: number; onOpen(hit: MemorySource): void; candidateCount: number;
}) {
  const [page, setPage] = useState<CandidatePage>();
  const [reload, setReload] = useState(0);
  const [caseRefresh, setCaseRefresh] = useState(0);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ text: string; receipt?: MemoryReceipt; error?: boolean }>();
  const disabled = pending || archived;
  const refresh = () => setReload(value => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void api<CandidatePage>("/memory/candidates?" + new URLSearchParams({ workspaceId }), { signal: controller.signal })
      .then(value => {
        if (controller.signal.aborted) return;
        setPage(value);
      }).catch(cause => {
        if (!controller.signal.aborted) setError(errorText(cause));
      });
    return () => controller.abort();
  }, [workspaceId, latestEventId, reload, candidateCount]);

  async function update(path: string, body: object, action: CandidateAction | "undo", item?: MemoryCandidate) {
    if (disabled) return;
    setPending(true);
    setNotice(undefined);
    try {
      const receipt = await api<MemoryReceipt>(path, { body });
      if (item) setPage(current => current && { ...current, candidates: current.candidates.filter(row => row.id !== item.id) });
      const target = item?.target === "facts" ? "项目事实" : "个人偏好";
      if (action === "accept") setNotice({ text: "已确认并更新" + target + "。", receipt });
      else setNotice({ text: action === "undo" ? "已撤销这次更新。" : "已忽略，未写入" + target + "。" });
      refresh();
    } catch (cause) {
      const conflict = cause instanceof ApiError && cause.status === 409;
      if (conflict) refresh();
      setNotice({ error: true, text: conflict ? "记录已变化，请核对刷新后的内容。" : errorText(cause) });
    } finally {
      setPending(false);
    }
  }
  function undo(roomId: string, eventId: number) {
    void update("/memory/undo", { roomId, eventId }, "undo");
  }
  const receipt = notice?.receipt;
  return <div className="mh-memory-workspace">
    <header>
      <div><h2>记忆与来源</h2>
        {page && <small data-semantic={page.semantic}><i/>{semanticLabels[page.semantic]}</small>}
      </div>
      <button type="button" className="icon-button" aria-label="刷新记忆" title="刷新记忆" disabled={pending}
        onClick={() => { refresh(); setCaseRefresh(value => value + 1); }}>
        <RefreshCw size={15}/>
      </button>
    </header>
    {error && <p role="alert" className="mh-dialog-error">{error}</p>}
    {!page && !error && <p role="status" className="mh-memory-status">正在读取待确认项…</p>}
    {notice && <div className="mh-candidate-notice" role={notice.error ? "alert" : "status"}>
      <span>{notice.text}</span>
      {receipt?.updateEventId && <button type="button" className="mh-memory-link" disabled={disabled}
        onClick={() => undo(receipt.roomId, receipt.updateEventId!)}><Undo2 size={13}/>撤销确认</button>}
    </div>}
    {page?.candidates.map(item => <PendingMemory key={item.id} item={item} workspaceId={workspaceId} disabled={disabled} onOpen={onOpen}
      onResolve={(action, content) => { void update("/memory/candidates/" + item.id, { roomId, action, content }, action, item); }} />)}
    <WorkExperience key={caseRefresh} workspaceId={workspaceId} disabled={disabled} onOpen={onOpen} />
    <MemoryProfiles workspaceId={workspaceId} activityId={String(activityId) + ":" + reload}
      controls={{ onOpen, workspaces, onUndo: undo, disabled }} />
  </div>;
}
