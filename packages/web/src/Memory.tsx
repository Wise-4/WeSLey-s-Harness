import { ArrowUpRight, Check, CircleHelp, FolderOpen, Pencil, Plus, Quote, RefreshCw, Search, Undo2, Upload, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { KnowledgeDoc, KnowledgeImportResult, MemoryCandidate, MemoryProfile, MemoryProfileTarget, MemoryScope, MemoryScopeFilter, SemanticState,
  MemorySectionResult, MemorySectionSelector, ScopedMemoryHit, TaskMemory } from "@myharness/shared";
import { api, ApiError, errorText, memoryProfilePath } from "./api.js";
import type { DirectoryListing, MemoryHit, MemorySource, RoomSummary, Workspace } from "./types.js";
import { MessageMarkdown } from "./MessageMarkdown.js";
import { TaskNote, taskChanges } from "./TaskNote.js";
import "./memory.css";

const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const scopeLabels: Record<MemoryScopeFilter, string> = {
  room: "当前房间", workspace: "工作区知识库", global: "全局记忆", all: "全部检索",
};
const scopes = ["room", "workspace", "global", "all"] as const;
const pageSize = 20;

interface ProfileControls {
  onOpen(hit: MemorySource): void;
  workspaces?: Workspace[];
  onUndo(roomId: string, eventId: number): void;
  disabled: boolean;
}

function MemoryProfileCard({ target, workspaceId, onSaved, activityId, controls }: {
  target: MemoryProfileTarget; workspaceId: string; onSaved?(): void; activityId?: number | string; controls?: ProfileControls;
}) {
  const heading = useId();
  const title = target === "preference" ? "个人偏好" : "项目事实";
  const path = memoryProfilePath(target, workspaceId);
  const writeRequest = useRef<AbortController | undefined>(undefined);
  const [profile, setProfile] = useState<MemoryProfile>();
  // 自动刷新可以更新档案，草稿只在用户明确处理冲突后才切换基线。
  const [draft, setDraft] = useState<{ text: string; revision: string }>();
  const [latest, setLatest] = useState<MemoryProfile>();
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void api<MemoryProfile>(path, { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setProfile(value); })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setNotice({ error: true, text: errorText(error) });
      });
    return () => controller.abort();
  }, [path, reload, activityId]);
  useEffect(() => () => writeRequest.current?.abort(), []);

  function resolveConflict(keepDraft: boolean) {
    if (!latest || !draft) return;
    setProfile(latest);
    setDraft({ text: keepDraft ? draft.text : latest.markdown, revision: latest.revision });
    setLatest(undefined);
    setNotice(undefined);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profile || !draft || latest || writeRequest.current || draft.text === profile.markdown) return;
    const request = new AbortController();
    writeRequest.current = request;
    const { signal } = request;
    setSaving(true);
    setNotice(undefined);
    try {
      const updated = await api<MemoryProfile>(path, {
        method: "PUT", body: { markdown: draft.text, expectedRevision: draft.revision }, signal,
      });
      if (signal.aborted) return;
      setProfile(updated);
      setDraft(undefined);
      setNotice({ text: "已保存。" });
      onSaved?.();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 409) {
        try {
          const current = await api<MemoryProfile>(path, { signal });
          if (!signal.aborted) setLatest(current);
        } catch (refreshError) {
          if (!signal.aborted) setNotice({ error: true, text: `档案已更新，草稿已保留。无法读取新版本（${errorText(refreshError)}）。` });
        }
      } else {
        setNotice({ error: true, text: errorText(error) });
      }
    } finally {
      writeRequest.current = undefined;
      if (!signal.aborted) setSaving(false);
    }
  }

  return <section className="mh-memory-profile" data-editing={draft !== undefined || undefined} aria-labelledby={heading}>
    <header className="mh-memory-result-heading">
      <h3 id={heading}>{title} <code>{target}.md</code></h3>
      {target === "facts" && profile && draft === undefined && <button type="button" className="button secondary"
        onClick={() => { setDraft({ text: profile.markdown, revision: profile.revision }); setNotice(undefined); }} aria-label={`编辑${title}`}>编辑</button>}
    </header>
    {target === "preference" && <p className="mh-memory-status">在对话中告诉房间负责人要记住的偏好。每次写入都可从消息记录撤销。</p>}
    {!profile && (notice
      ? <button type="button" className="button secondary"
        onClick={() => { setNotice(undefined); setReload((value) => value + 1); }}>重试</button>
      : <p className="mh-memory-status" role="status">正在读取…</p>)}
    {profile && draft === undefined && (profile.markdown.trim()
      ? controls ? <div className="mh-memory-profile-text" tabIndex={0}><MessageMarkdown text={profile.markdown} /></div>
        : <pre className="mh-memory-profile-text" tabIndex={0}>{profile.markdown}</pre>
      : <p className="mh-memory-status">暂无内容。</p>)}
    {controls && !!profile?.evidence?.length && draft === undefined && <details className="mh-memory-evidence">
      <summary>条目来源 · {profile.evidence.length}</summary>
      {profile.evidence.map(item => {
        const sourceId = item.provenance.sourceEventId;
        const name = controls.workspaces?.find(space => space.id === item.sourceWorkspaceId)?.name;
        return <div key={item.updateEventId}>
          <p>{item.content}</p>
          <small>{{ explicit: "明确记录", observed: "观察", inferred: "推断" }[item.provenance.kind]} · {item.section}</small>
          <div className="mh-memory-actions">
            <button type="button" className="mh-memory-link" onClick={() => controls.onOpen({
              workspaceId: item.sourceWorkspaceId, roomId: item.sourceRoomId, sourceEventId: sourceId,
            })}>{name ?? "来源"} · 原文 #{sourceId}<ArrowUpRight size={13}/></button>
            <button type="button" className="mh-memory-link" disabled={controls.disabled}
              onClick={() => controls.onUndo(item.sourceRoomId, item.updateEventId)}>撤销更新</button>
          </div>
        </div>;
      })}
    </details>}
    {draft !== undefined && <form onSubmit={save}>
      <label>{title} Markdown
        <textarea className="field" value={draft.text} rows={7} disabled={saving}
          onChange={(event) => setDraft({ ...draft, text: event.currentTarget.value })} />
      </label>
      {latest && <div className="mh-memory-profile-conflict">
        <p role="alert">档案已有更新，草稿已保留。核对最新版本后再保存。</p>
        <pre className="mh-memory-profile-text" tabIndex={0} aria-label="最新版本">{latest.markdown}</pre>
        <div className="mh-memory-actions">
          <button type="button" className="button secondary" onClick={() => resolveConflict(false)}>使用最新版本</button>
          <button type="button" className="button secondary" onClick={() => resolveConflict(true)}>保留草稿继续编辑</button>
        </div>
      </div>}
      <div className="mh-memory-actions">
        <button type="button" className="button secondary" disabled={saving}
          onClick={() => {
            if (latest) setProfile(latest);
            setDraft(undefined);
            setLatest(undefined);
            setNotice(undefined);
          }}>取消</button>
        <button type="submit" className="button primary" disabled={saving || !!latest || draft.text === profile?.markdown}>
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </form>}
    {notice && <p className={notice.error ? "harness-dialog-error" : "mh-memory-status"}
      role={notice.error ? "alert" : "status"}>{notice.text}</p>}
  </section>;
}

export function MemoryProfiles({ workspaceId, activityId, onSaved, controls }: {
  workspaceId: string; activityId?: number | string; onSaved?(): void; controls?: ProfileControls;
}) {
  return <div className="mh-memory-profiles">
    <MemoryProfileCard target="preference" workspaceId={workspaceId} onSaved={onSaved} activityId={activityId} controls={controls} />
    <MemoryProfileCard key={workspaceId} target="facts" workspaceId={workspaceId} onSaved={onSaved} activityId={activityId} controls={controls} />
  </div>;
}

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
    {invalid && <p className="harness-dialog-error" role="alert">请使用单行文字，最长 512 字节。</p>}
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

interface CasePage { cases: TaskMemory[]; beforeId?: number }

function WorkExperience({ workspaceId, disabled, onOpen }: {
  workspaceId: string; disabled: boolean; onOpen(hit: MemorySource): void;
}) {
  const [page, setPage] = useState<CasePage>();
  const [query, setQuery] = useState<{ beforeId?: number }>({});
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<number>();
  const [archiveView, setArchiveView] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { beforeId } = query;
    const params = new URLSearchParams({ workspaceId, limit: beforeId ? "6" : "2", archive: archiveView ? "archived" : "active" });
    if (beforeId) params.set("beforeId", String(beforeId));
    setLoading(true);
    setError("");
    void api<CasePage>("/memory/cases?" + params, { signal: controller.signal })
      .then(value => {
        if (!controller.signal.aborted) setPage(current => beforeId && current
          ? { ...value, cases: current.cases.concat(value.cases) } : value);
      })
      .catch(cause => {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 404) setPage({ cases: [] });
        else setError(errorText(cause));
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [workspaceId, query, archiveView]);

  async function toggle(item: TaskMemory) {
    const excluded = !item.excluded;
    setPending(item.sourceEventId);
    setNotice("");
    setError("");
    try {
      await api("/memory/cases/" + item.sourceEventId, { body: { roomId: item.roomId, excluded } });
      setPage(current => current && { ...current, cases: current.cases.map(row =>
        row.sourceEventId === item.sourceEventId ? { ...row, excluded } : row) });
      setNotice(excluded ? "已从接手候选中排除，原件保留。" : "已恢复为接手候选。");
      taskChanges.dispatchEvent(new Event(String(item.sourceEventId)));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        setNotice("来源记录已变化，请核对最新内容。");
        setQuery({});
      } else setError(errorText(cause));
    } finally {
      setPending(undefined);
    }
  }

  return <section aria-label="工作经验" className="mh-work-experience">
    <h3>工作经验 <small>本项目</small>
      <button type="button" className="mh-memory-link" aria-pressed={archiveView}
        onClick={() => { setArchiveView(!archiveView); setQuery({}); }}>
        {archiveView ? "返回在用经验" : "查看已归档经验"}
      </button>
    </h3>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!error && !page?.cases.length && <p className="mh-memory-status">{page ? "暂时没有工作经验。" : "正在读取工作经验…"}</p>}
    {page?.cases.map(item => <TaskNote key={item.sourceEventId} item={item} onOpen={onOpen}>
      {item.archived ? <small>恢复来源房间后可更改</small>
        : <button type="button" className="mh-note-action" disabled={disabled || !!pending || loading}
          onClick={() => void toggle(item)}>{pending === item.sourceEventId ? "更新中…" : item.excluded ? "恢复接手" : "排除接手"}</button>}
    </TaskNote>)}
    {page?.beforeId && <button type="button" className="mh-memory-link" disabled={loading || !!pending}
      onClick={() => setQuery({ beforeId: page.beforeId })}>{loading ? "正在读取…" : "查看更多工作经验"}</button>}
  </section>;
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
    {error && <p role="alert" className="harness-dialog-error">{error}</p>}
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

const managedProfileDoc = (docId?: string) => docId?.startsWith("memory-profile:");

function MemoryDirectoryPicker({ start, onSelect, onClose }: {
  start: string; onSelect(path: string): void; onClose(): void;
}) {
  const [path, setPath] = useState(start);
  const [state, setState] = useState<{ path: string; directory?: DirectoryListing; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    void api<DirectoryListing>("/workspaces/directories?" + new URLSearchParams({ path }), { signal: controller.signal })
      .then((directory) => { if (!controller.signal.aborted) setState({ path, directory }); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setState({ path, error: errorText(error) }); });
    return () => controller.abort();
  }, [path]);
  const current = state?.path === path ? state : undefined;
  const folder = current?.directory;
  return <section className="mh-memory-directories" aria-label="本机目录选择器">
    {folder ? <>
      <div className="mh-memory-directory-header"><code>{folder.path}</code>
        <button type="button" className="button secondary" disabled={!folder.parent}
          onClick={() => folder.parent && setPath(folder.parent)}>上一级</button>
      </div>
      <div className="mh-memory-actions">
        {folder.shortcuts.map((shortcut) => <button key={shortcut.label} type="button" className="button secondary"
          onClick={() => setPath(shortcut.path)}>{shortcut.label}</button>)}
      </div>
      <div className="mh-memory-directory-list">
        {folder.entries.map((entry) => <button type="button" key={entry.path} className="button secondary"
          onClick={() => setPath(entry.path)}><FolderOpen size={14} aria-hidden="true" />{entry.name}</button>)}
        {!folder.entries.length && <p className="mh-memory-status">没有可浏览的子目录。</p>}
      </div>
    </> : current?.error ? <p className="harness-dialog-error" role="alert">{current.error}</p>
      : <p className="mh-memory-status" role="status">正在读取目录…</p>}
    <div className="mh-memory-actions">
      <button type="button" className="button secondary" onClick={onClose}>关闭目录选择</button>
      <button type="button" className="button primary" disabled={!folder} onClick={() => folder && onSelect(folder.path)}>选用此目录</button>
    </div>
  </section>;
}

function KnowledgeInput({ kind, scope, workspace, roomId, busy, onClose, onSubmit }: {
  kind: "note" | "import"; scope: MemoryScopeFilter; workspace: Workspace; roomId?: string; busy: boolean;
  onClose(): void; onSubmit(scope: MemoryScope, form: { title: string; text: string; path: string; tags: string[] }): void;
}) {
  const initial = scope === "global" ? "global" : kind === "note" && scope === "room" && roomId ? "room" : "workspace";
  const [target, setTarget] = useState<MemoryScope>(initial);
  const pathId = useId();
  const [path, setPath] = useState("");
  const [picker, setPicker] = useState(false);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const tags = String(data.get("tags") ?? "").split(/[,，]/u).map((tag) => tag.trim()).filter(Boolean);
    onSubmit(target, { title: String(data.get("title") ?? "").trim(), text: String(data.get("text") ?? ""), path: path.trim(), tags });
  }
  return <form className="mh-memory-entry-form" onSubmit={submit} aria-label={kind === "note" ? "新增笔记" : "导入本机文档"}>
    <label>存放范围
      <select className="field" value={target} onChange={(event) => setTarget(event.target.value as MemoryScope)} disabled={busy}>
        {kind === "note" && roomId && <option value="room">{scopeLabels.room}</option>}
        <option value="workspace">{scopeLabels.workspace}</option>
        <option value="global">{scopeLabels.global}</option>
      </select>
    </label>
    {target === "global" && <p className="mh-memory-status">保存后，所有工作区的角色均可检索。</p>}
    {kind === "note" ? <>
      <label>标题<input className="field" name="title" required maxLength={256} disabled={busy} autoFocus /></label>
      <label>Markdown 或纯文本<textarea className="field" name="text" rows={7} required disabled={busy}
        placeholder="粘贴设计、复盘或阶段结论" /></label>
    </> : <>
      <div className="mh-memory-path-field">
        <label htmlFor={pathId}>文件或目录绝对路径</label>
        <div className="mh-memory-form">
          <input className="field" id={pathId} value={path} onChange={(event) => setPath(event.target.value)} required
            placeholder=".md、.markdown、.txt 或所在目录" disabled={busy} />
          <button type="button" className="button secondary" onClick={() => setPicker(!picker)} disabled={busy}
            aria-expanded={picker}>浏览目录</button>
        </div>
      </div>
      {picker && <MemoryDirectoryPicker start={workspace.repoRoot}
        onClose={() => setPicker(false)} onSelect={(selected) => { setPath(selected); setPicker(false); }} />}
    </>}
    <label>标签（可选）<input className="field" name="tags" placeholder="用逗号分隔" disabled={busy} /></label>
    <div className="mh-memory-actions">
      <button type="button" className="button secondary" onClick={onClose} disabled={busy}>取消</button>
      <button type="submit" className="button primary" disabled={busy}>{busy ? "处理中…" : kind === "note" ? "保存笔记" : "导入并同步"}</button>
    </div>
  </form>;
}

type MemoryPage = { docs: KnowledgeDoc[] } | { hits: ScopedMemoryHit[] };
type Removal = { kind: "doc" | "item"; id: string | number; title: string };

function formatImport(result: KnowledgeImportResult): string {
  return `新增 ${result.imported} · 更新 ${result.updated} · 未变 ${result.unchanged} · 清理 ${result.deleted}`;
}

function ArchiveIndexSearch() {
  const [path, setPath] = useState(() => localStorage.getItem("myharness.v8.archive") ?? "");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Array<{ roomId: string; title: string; actorType: string; createdAt: number; content: string }>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function search(event: FormEvent) {
    event.preventDefault();
    if (!query.trim()) return;
    setBusy(true); setError(""); setHits(undefined);
    try {
      if (path.trim()) localStorage.setItem("myharness.v8.archive", path.trim());
      const result = await api<{ hits: typeof hits }>("/maintenance/archive-query", {
        body: { ...(path.trim() && { path: path.trim() }), query: query.trim() },
      });
      setHits(result.hits ?? []);
    } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  return <details className="mh-memory-archive-index">
    <summary>独立归档索引</summary>
    <p className="harness-dialog-hint">只读查询 V8 离线索引。留空使用受控数据目录的 <code>archives/v8.sqlite</code>。原件不进入当前工作区记忆，也不会出现在默认目录。</p>
    <form className="mh-memory-form" onSubmit={(event) => void search(event)}>
      <input className="field harness-mono" aria-label="归档索引路径" placeholder="默认 archives/v8.sqlite" value={path}
        onChange={(event) => setPath(event.currentTarget.value)} disabled={busy} />
      <input className="field" aria-label="归档检索词" placeholder="按需检索旧会话" value={query}
        onChange={(event) => setQuery(event.currentTarget.value)} disabled={busy} />
      <button type="submit" className="button secondary" disabled={busy || !query.trim()}>
        <Search size={15} aria-hidden="true" /> 查询
      </button>
    </form>
    {error && <p className="harness-dialog-error" role="alert">{error}</p>}
    {hits && <ul className="mh-memory-results" aria-label="独立归档结果">
      {hits.map((hit, index) => <li key={hit.roomId + ":" + hit.createdAt + ":" + index}>
        <div className="mh-memory-result-heading"><strong>{hit.title}</strong><time dateTime={new Date(hit.createdAt).toISOString()}>{dateFormat.format(hit.createdAt)}</time></div>
        <p>{hit.content}</p>
        <div className="mh-memory-result-footer"><span>{hit.actorType === "human" ? "操作者" : "Agent"} · 只读归档</span></div>
      </li>)}
      {!hits.length && <li className="mh-memory-status">没有匹配的归档记录。</li>}
    </ul>}
  </details>;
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
  const detailPanel = useRef<HTMLElement>(null);
  const sourceRequest = useRef<AbortController | undefined>(undefined);
  const detailRequest = useRef<AbortController | undefined>(undefined);
  const actionRequest = useRef<AbortController | undefined>(undefined);
  const [scope, setScope] = useState<MemoryScopeFilter>("workspace");
  const [archiveView, setArchiveView] = useState(false);
  const [query, setQuery] = useState("");
  const [searched, setSearched] = useState("");
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [listing, setListing] = useState<{ key: string; page?: MemoryPage; error?: string }>();
  const [detail, setDetail] = useState<MemorySectionResult>();
  const [detailPending, setDetailPending] = useState(false);
  const [opening, setOpening] = useState<number>();
  const [entry, setEntry] = useState<"note" | "import">();
  const [removal, setRemoval] = useState<Removal>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const roomNames = new Map(rooms.map(({ id, title }) => [id, title]));
  const context = { workspaceId: workspace.id, ...(roomId && { roomId }) };
  const params = new URLSearchParams({ ...context, scope, archive: archiveView ? "archived" : "active",
    limit: String(pageSize), offset: String(offset), ...(searched && { query: searched }) });
  const listPath = `/memory?${params}`;
  const listKey = `${listPath}&revision=${revision}`;
  const list = listing?.key === listKey ? listing : undefined;
  const page = list?.page;
  const size = page ? "docs" in page ? page.docs.length : page.hits.length : 0;

  function refreshList() {
    setRevision((value) => value + 1);
  }

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    input.current?.focus();
    return () => {
      sourceRequest.current?.abort();
      detailRequest.current?.abort();
      actionRequest.current?.abort();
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
      setRevision((value) => value + 1);
    } catch (error) {
      if (!controller.signal.aborted) setNotice({ text: errorText(error), error: true });
    } finally {
      actionRequest.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function saveEntry(target: MemoryScope, form: { title: string; text: string; path: string; tags: string[] }) {
    void mutate(async (signal) => {
      const ownership = { scope: target, ...(target !== "global" && { workspaceId: workspace.id }),
        ...(target === "room" && { roomId }) };
      const text = entry === "note"
        ? await api<KnowledgeDoc>("/memory/notes", { body: { ...ownership, title: form.title, text: form.text, tags: form.tags }, signal })
          .then(() => "笔记已保存。")
        : formatImport(await api<KnowledgeImportResult>("/memory/import-path", { body: { ...ownership, path: form.path, tags: form.tags }, signal }));
      if (!signal.aborted) {
        setScope(target);
        setEntry(undefined);
        setOffset(0);
        setQuery("");
        setSearched("");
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

  return <dialog className="harness-dialog mh-memory-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    <header className="harness-dialog-head">
      <div><h2 id={titleId}>项目知识与记忆</h2><p>{workspace.name}{roomId && roomNames.get(roomId) ? " · " + roomNames.get(roomId) : ""}</p></div>
      <button type="button" className="icon-button" aria-label="关闭项目记忆" onClick={onClose} disabled={busy}><X size={18} aria-hidden="true" /></button>
    </header>
    <div className="mh-memory-body">
      <MemoryProfiles workspaceId={workspace.id} onSaved={refreshList} />
      <ArchiveIndexSearch />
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
      {notice && <p className={notice.error ? "harness-dialog-error" : "mh-memory-status"}
        role={notice.error ? "alert" : "status"}>{notice.text}</p>}
      {removal && <section className="mh-memory-removal" aria-label="删除确认">
        <p>删除「{removal.title}」{removal.kind === "doc" ? "及全部章节" : "的此条记忆"}？</p>
        <button type="button" className="button secondary" disabled={busy} onClick={() => setRemoval(undefined)}>取消</button>
        <button type="button" className="button danger" disabled={busy} onClick={confirmRemoval}>确认删除</button>
      </section>}
      <section id={viewId} role="tabpanel" aria-labelledby={`${viewId}-${scope}`}>
        {!list ? <p className="mh-memory-status" role="status">{searched ? "正在搜索…" : "正在读取目录…"}</p>
          : list.error ? <p className="harness-dialog-error" role="alert">{list.error}</p>
          : !size ? <p className="mh-memory-status" role="status">{searched ? `未找到与「${searched}」相关的记录。` : "此范围暂无知识文档。"}</p>
          : page && "docs" in page ? <ul className="mh-memory-results" aria-label="知识文档目录">
            {page.docs.map((doc) => <li key={doc.docId}>
              <div className="mh-memory-result-heading"><strong>{doc.title}</strong>{doc.archivedAt && <small>已归档</small>}
                <time dateTime={new Date(doc.updatedAt).toISOString()}>{dateFormat.format(doc.updatedAt)}</time></div>
              {doc.summary && <p>{doc.summary}</p>}
              {doc.sourcePath && <code className="mh-memory-source-path">{doc.sourcePath}</code>}
              {doc.tags.length > 0 && <div className="mh-memory-tags">{doc.tags.map((tag) => <span key={tag}>{tag}</span>)}</div>}
              <div className="mh-memory-result-footer">
                <span>{scopeLabels[doc.scope]} · {doc.sectionCount} 节</span>
                <div className="mh-memory-actions">
                  <button type="button" className="button secondary" disabled={busy || detailPending}
                    onClick={() => { void readSection({ docId: doc.docId }); }}>查看章节</button>
                  {doc.archivedAt ? <button type="button" className="button secondary" disabled={busy}
                    onClick={() => restoreDoc(doc.docId)}>恢复资料</button> : !managedProfileDoc(doc.docId) && <>
                    {doc.sourcePath && <button type="button" className="button secondary" disabled={busy} onClick={() => resync(doc.docId)}>重新同步</button>}
                    <button type="button" className="button secondary" disabled={busy}
                      onClick={() => setRemoval({ kind: "doc", id: doc.docId, title: doc.title })}>删除文档</button>
                  </>}
                </div>
              </div>
            </li>)}
          </ul> : page && "hits" in page && <ul className="mh-memory-results" aria-label="记忆搜索结果">
            {page.hits.map((hit) => <li key={hit.id}>
              <div className="mh-memory-result-heading"><strong>{hit.title}</strong><time dateTime={new Date(hit.createdAt).toISOString()}>{dateFormat.format(hit.createdAt)}</time></div>
              {hit.sectionPath && <p className="mh-memory-status">{hit.sectionPath}</p>}
              {hit.snippet && <p>{hit.snippet}</p>}
              <div className="mh-memory-result-footer">
                <span>{scopeLabels[hit.scope]}{hit.roomId && roomNames.get(hit.roomId) ? " · " + roomNames.get(hit.roomId) : ""}</span>
                <div className="mh-memory-actions">
                  {hit.sourceEventId !== undefined && <button type="button" className="button secondary" disabled={busy || opening !== undefined}
                    aria-label={`查看原话 ${hit.title}`} onClick={() => { void viewSource(hit); }}>
                    {opening === hit.id ? "打开中…" : "查看原话"} <ArrowUpRight size={14} aria-hidden="true" />
                  </button>}
                  <button type="button" className="button secondary" disabled={busy || detailPending}
                    onClick={() => { void readSection({ itemId: hit.id }); }}>阅读片段</button>
                  {!managedProfileDoc(hit.docId) && <button type="button" className="button secondary" disabled={busy}
                    onClick={() => setRemoval({ kind: "item", id: hit.id, title: hit.title })}>删除条目</button>}
                </div>
              </div>
            </li>)}
          </ul>}
        {(offset > 0 || size === pageSize) && <div className="mh-memory-actions mh-memory-pages">
          <button type="button" className="button secondary" disabled={busy || !list || offset === 0}
            onClick={() => { closeDetail(); setOffset(Math.max(0, offset - pageSize)); }}>上一页</button>
          <button type="button" className="button secondary" disabled={busy || !list || size < pageSize}
            onClick={() => { closeDetail(); setOffset(offset + pageSize); }}>下一页</button>
        </div>}
      </section>
      {(detailPending || detail) && <section className="mh-memory-detail" aria-label="知识内容" ref={detailPanel} tabIndex={-1}>
        <div className="mh-memory-result-heading">
          <strong>{detail?.kind === "index" ? detail.doc.title : detail?.item.title ?? "正在读取…"}</strong>
          <button type="button" className="icon-button" aria-label="关闭知识内容" onClick={closeDetail}><X size={16} aria-hidden="true" /></button>
        </div>
        {detail?.kind === "index" ? <ul className="mh-memory-sections">
          {detail.sections.map((section) => <li key={section.sectionId}>
            <button type="button" className="button secondary" disabled={busy || detailPending}
              onClick={() => { void readSection({ itemId: section.sectionId }); }}>{section.sectionPath || section.title}</button>
            {section.summary && <p className="mh-memory-status">{section.summary}</p>}
          </li>)}
        </ul> : detail?.kind === "section" && <>
          {detail.item.sectionPath && <p className="mh-memory-status">{detail.item.sectionPath}</p>}
          <pre>{detail.text}</pre>
          {detail.item.docId && <button type="button" className="button secondary" disabled={busy || detailPending}
            onClick={() => { void readSection({ docId: detail.item.docId }); }}>返回章节目录</button>}
        </>}
        {detail?.truncated && <p className="mh-memory-status">返回内容已截断。可通过搜索定位其他切片。</p>}
      </section>}
    </div>
  </dialog>;
}
