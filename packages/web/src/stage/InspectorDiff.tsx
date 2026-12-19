import { ChevronRight, FileCode2, GitBranch, ListTree, RefreshCw } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode, type RefObject } from "react";
import { parsePatch, type DiffSourceKind, type DiffSourceResult, type LocalBranches, type PatchFile, type RoleProfile, type TaskCheckpoint } from "@myharness/shared";
import { api, errorText, roomPath } from "../shared/api.js";
import { PatchView, type DiffView } from "./DiffReview.js";
import { readPreference, savePreference } from "../shared/preferences.js";
import type { RoomDetail } from "../shared/types.js";

const viewStorageKey = "myharness.diff.view";

function FileCounts({ file }: { file: PatchFile }) {
  return <span className="mh-inspector-file-counts" aria-label={`新增 ${file.additions} 行，删除 ${file.deletions} 行`}>
    <span data-tone="add">+{file.additions}</span>
    <span data-tone="remove">−{file.deletions}</span>
  </span>;
}

function DiffPath({ path }: { path: string }) {
  const index = path.lastIndexOf("/");
  if (index < 0) return <code title={path}><span className="mh-diff-name">{path}</span></code>;
  return <code title={path}>
    <span className="mh-diff-dir">{path.slice(0, index + 1)}</span>
    <span className="mh-diff-name">{path.slice(index + 1)}</span>
  </code>;
}

const diffSources: Array<{ id: DiffSourceKind; label: string; title: string }> = [
  { id: "task", label: "任务", title: "任务工作树改动（支持批注）" },
  { id: "working_tree", label: "工作区", title: "主仓库未提交改动（只读）" },
  { id: "branch", label: "分支", title: "本地分支三点对比（只读）" },
];

export function DiffSourcePicker({ source, onSourceChange, hasTask, branches, branch, onBranchChange, branchesError, onRefresh, loading,
  projects, projectRoot, onProjectChange }: {
  source: DiffSourceKind;
  onSourceChange(source: DiffSourceKind): void;
  hasTask: boolean;
  projects: Array<{ name: string; repoRoot: string }>;
  projectRoot?: string;
  onProjectChange(project: string): void;
  branches?: LocalBranches;
  branch?: string;
  onBranchChange(branch: string): void;
  branchesError?: string;
  onRefresh(): void;
  loading: boolean;
}) {
  return <>
    <div className="mh-diff-source-controls">
      <div className="mh-file-sources mh-diff-sources" role="group" aria-label="Diff 对比源">
        {diffSources.map(({ id, label, title }) => (
          <button key={id} type="button" aria-pressed={source === id} disabled={id === "task" && !hasTask}
            title={id === "task" && !hasTask ? "当前房间还没有任务工作树" : title}
            onClick={() => onSourceChange(id)}>{label}</button>
        ))}
      </div>
      <button type="button" className="icon-button mh-diff-refresh-icon"
        aria-label="刷新 Diff" title="刷新 Diff"
        disabled={loading || (source === "branch" && !branch && !branchesError)} onClick={onRefresh}>
        <RefreshCw size={14} aria-hidden="true" />
      </button>
    </div>
    {source !== "task" && projects.length > 1 && <div className="mh-diff-branch-bar">
      <select className="field" aria-label="Diff 项目" value={projectRoot ?? ""} onChange={(event) => onProjectChange(event.currentTarget.value)}>
        {projects.map((project) => <option key={project.repoRoot} value={project.repoRoot}>{project.name} · {project.repoRoot}</option>)}
      </select>
    </div>}
    {source === "branch" && <div className="mh-diff-branch-bar">
      <GitBranch size={13} aria-hidden="true" />
      <select className="field" aria-label="目标分支" value={branch ?? ""} disabled={!branches?.branches.length}
        onChange={(event) => onBranchChange(event.currentTarget.value)}>
        {!branch && <option value="">{branchesError ? "读取失败" : branches ? "没有本地分支" : "读取分支中…"}</option>}
        {branches?.branches.map((name) => <option key={name} value={name}>{name}{name === branches.current ? "（当前）" : ""}</option>)}
      </select>
    </div>}
  </>;
}

export function DiffPanel({ files, error, loading, empty, meta, scroller, actions, review, sourcePicker, children }: {
  files: PatchFile[];
  error?: string;
  loading?: boolean;
  empty: string;
  meta?: string;
  scroller: RefObject<HTMLDivElement | null>;
  actions?: ReactNode;
  review?: React.ComponentProps<typeof PatchView>["review"];
  sourcePicker: ReactNode;
  children?: ReactNode;
}) {
  const id = useId();
  const [view, setView] = useState<DiffView>(() => readPreference(viewStorageKey) === "split" ? "split" : "unified");
  const [open, setOpen] = useState<Set<string>>();
  const [jumpOpen, setJumpOpen] = useState(false);
  const [headers, setHeaders] = useState(false);
  const [focusFile, setFocusFile] = useState<{ path: string }>();
  const sections = useRef(new Map<string, HTMLElement>());
  const isOpen = (path: string) => open?.has(path) ?? files[0]?.path === path;
  const allExpanded = files.length > 0 && files.every((file) => isOpen(file.path));
  const totals = useMemo(() => files.reduce((acc, file) => ({
    add: acc.add + file.additions, del: acc.del + file.deletions,
  }), { add: 0, del: 0 }), [files]);

  function changeView(next: DiffView) {
    setView(next);
    savePreference(viewStorageKey, next);
  }

  function showFile(path: string, opened: boolean) {
    setOpen((previous) => {
      const next = new Set(previous ?? files.slice(0, 1).map((file) => file.path));
      if (opened) next.add(path);
      else next.delete(path);
      return next;
    });
  }

  function toggleAll() {
    setOpen(allExpanded ? new Set() : new Set(files.map((file) => file.path)));
  }

  useLayoutEffect(() => {
    if (!focusFile) return;
    const view = scroller.current;
    const target = sections.current.get(focusFile.path);
    if (view && target) {
      const offset = target.getBoundingClientRect().top - view.getBoundingClientRect().top;
      target.querySelector("button")?.focus({ preventScroll: true });
      view.scrollTo({
        top: view.scrollTop + offset - 12,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      });
    }
  }, [focusFile, scroller]);

  const header = <>
    <div className="mh-inspector-diff-toolbar">
      {sourcePicker}
      <div className="mh-inspector-view-toggle" role="group" aria-label="Diff 视图">
        <button type="button" aria-pressed={view === "unified"} title="Unified · 单栏" onClick={() => changeView("unified")}>Unified</button>
        <button type="button" aria-pressed={view === "split"} title="Split · 双栏" onClick={() => changeView("split")}>Split</button>
      </div>
    </div>
    {children}
    {actions}
  </>;
  if (loading) return <>{header}<p className="mh-inspector-empty" role="status">正在读取 Diff…</p></>;
  if (error) return <>{header}<p className="mh-inspector-error" role="status">{error}</p></>;
  if (!files.length) return <>{header}<div className="mh-diff-empty-state">
    {meta && <code className="mh-diff-ref-chip">{meta}</code>}
    <p className="mh-inspector-empty">{empty}</p>
  </div></>;
  return <>
    {header}
    <div className="mh-diff-summary-bar">
      <div className="mh-diff-summary-info">
        {meta && <code className="mh-diff-ref-chip" title={meta}>{meta}</code>}
        <span className="mh-diff-file-count">{files.length} 个文件</span>
        <span className="mh-inspector-file-counts" aria-label={`共新增 ${totals.add} 行，删除 ${totals.del} 行`}>
          <span data-tone="add">+{totals.add}</span>
          <span data-tone="remove">−{totals.del}</span>
        </span>
      </div>
      <div className="mh-diff-summary-tools">
        {totals.add + totals.del > 0 && <button type="button" className="mh-diff-mini-btn" aria-pressed={headers}
          title="切换原始 Git 文件头" onClick={() => setHeaders(!headers)}>Git 文件头</button>}
        {files.length > 3 && <button type="button" className="mh-diff-mini-btn" aria-expanded={jumpOpen}
          onClick={() => setJumpOpen((value) => !value)}>
          <ListTree size={12} aria-hidden="true" />文件目录
        </button>}
        {files.length > 1 && <button type="button" className="mh-diff-mini-btn" onClick={toggleAll}>
          {allExpanded ? "全部收起" : "全部展开"}
        </button>}
      </div>
    </div>
    {files.length > 3 && jumpOpen && <ul className="mh-inspector-files" aria-label="Git diff 文件">
      {files.map((file, index) => <li key={file.path}>
        <button type="button" aria-controls={`${id}-file-${index}`} onClick={() => {
          showFile(file.path, true);
          setFocusFile({ path: file.path });
        }}>
          <FileCode2 size={14} aria-hidden="true" />
          <DiffPath path={file.path} />
          <FileCounts file={file} />
        </button>
      </li>)}
    </ul>}
    <div className="mh-inspector-patches">
      {files.map((file, index) => {
        const expanded = isOpen(file.path);
        const sectionId = `${id}-file-${index}`;
        const patchId = `${id}-patch-${index}`;
        return <section key={file.path} id={sectionId} className="mh-inspector-patch-section"
          ref={(node) => {
            if (node) sections.current.set(file.path, node);
            else sections.current.delete(file.path);
          }}>
          <button type="button" className="mh-inspector-patch-heading" aria-expanded={expanded}
            aria-controls={patchId} onClick={() => showFile(file.path, !expanded)}>
            <ChevronRight className="mh-patch-chevron" size={14} aria-hidden="true" />
            <FileCode2 className="mh-patch-file-icon" size={14} aria-hidden="true" />
            <span>
              <DiffPath path={file.path} />
              {file.previousPath && <small title={file.previousPath}>原路径 {file.previousPath}</small>}
            </span>
            {file.binary && <small className="mh-inspector-binary">二进制</small>}
            <FileCounts file={file} />
          </button>
          <div id={patchId} hidden={!expanded}>
            {expanded && (file.lines.length ? <PatchView file={file} view={view} headers={headers} review={review} />
              : <p className="mh-inspector-empty">暂无可显示的补丁。</p>)}
          </div>
        </section>;
      })}
    </div>
  </>;
}

export function LazyStageDiff({ path, label, revision, scroller }: {
  path: string; label: string; revision?: string; scroller: RefObject<HTMLDivElement | null>;
}) {
  const [open, setOpen] = useState(false);
  return <details className="mh-child-diff" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{label}</summary>
    {open && <StageDiff path={path} label={label} revision={revision} scroller={scroller} />}
  </details>;
}

function StageDiff({ path, label, revision, scroller }: {
  path: string; label: string; revision?: string; scroller: RefObject<HTMLDivElement | null>;
}) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<DiffSourceResult>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void api<DiffSourceResult>(path, { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setResult(value); })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorText(cause)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [path, revision, attempt]);
  const files = useMemo(() => result ? parsePatch(result.patch, result.files) : [], [result]);

  return <section aria-label={label}>
    <DiffPanel files={files} error={error} loading={loading}
      empty="此快照没有文件改动" meta={result && `${result.base.slice(0, 12)} → ${result.target.slice(0, 12)}`}
      scroller={scroller} sourcePicker={<div className="mh-child-diff-heading">
        <button type="button" className="icon-button" aria-label={`刷新${label}`} title={`刷新${label}`}
          onClick={() => setAttempt((value) => value + 1)} disabled={loading}><RefreshCw size={14} aria-hidden="true" /></button>
      </div>} />
  </section>;
}

const checkpointTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

export function TaskCheckpoints({ room, roles, busy, onRestored }: {
  room: RoomDetail; roles: RoleProfile[]; busy: boolean; onRestored?(): void;
}) {
  const path = roomPath(room.id) + "/checkpoints";
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<TaskCheckpoint[]>();
  const [selected, setSelected] = useState<TaskCheckpoint>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const lastCheckpoint = room.events.findLast(({ kind }) => kind === "checkpoint.created")?.id;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api<TaskCheckpoint[]>(path, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) { setItems(value); setError(""); }
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(errorText(cause));
    });
    return () => controller.abort();
  }, [open, path, lastCheckpoint, revision]);

  async function restore(checkpoint: TaskCheckpoint) {
    if (pending || busy || room.hasActiveJob) return;
    setPending(true);
    setError("");
    try {
      await api(`${path}/${checkpoint.id}/restore`, { body: {} });
      setSelected(undefined);
      setRevision((value) => value + 1);
      onRestored?.();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  return <details className="mh-checkpoints" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>历史节点（Checkpoints）</summary>
    {open && <div>
      {error && <p className="mh-inspector-error" role="alert">{error}</p>}
      {!items && !error && <p role="status">正在加载…</p>}
      {items?.length === 0 && <p>此任务还没有历史节点。</p>}
      {!!items?.length && <ul>{items.map((checkpoint) => {
        const role = roles.find(({ id }) => id === checkpoint.roleId);
        return <li key={checkpoint.id}>
          <span title={checkpoint.summary}>
            <time dateTime={new Date(checkpoint.createdAt).toISOString()}>{checkpointTime.format(checkpoint.createdAt)}</time>
            {" · "}{role ? `@${role.handle}` : "历史角色"}
          </span>
          <button type="button" className="button secondary" disabled={busy || pending || room.hasActiveJob}
            onClick={() => { setSelected(checkpoint); setError(""); }}>回滚</button>
        </li>;
      })}</ul>}
      {selected && <div className="mh-checkpoint-confirm">
        <p>确认回滚到 {checkpointTime.format(selected.createdAt)}？当前工作目录与暂存区将恢复到该节点。</p>
        <button type="button" className="button secondary" disabled={pending} onClick={() => setSelected(undefined)}>取消</button>
        <button type="button" className="button danger" disabled={busy || pending || room.hasActiveJob} onClick={() => { void restore(selected); }}>
          {pending ? "回滚中…" : "确认回滚"}
        </button>
      </div>}
    </div>}
  </details>;
}
