import { Activity, CheckCircle2, ChevronRight, ClipboardCheck, FileCode2, GitBranch, GitCommitHorizontal, PanelRightClose, RefreshCw, Terminal, Undo2 } from "lucide-react";
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { heldWriterTarget, type DiffSourceKind, type DiffSourceResult, type GitSnapshot, type LocalBranches, type RoleProfile, type TaskCheckpoint } from "@myharness/shared";
import { api, errorText, roomPath, workspacePath } from "./api.js";
import { DiffReviewActions, PatchView, readDiffView, saveDiffView, useDiffComments, type DiffView } from "./DiffReview.js";
import { MarkdownLink } from "./MarkdownLink.js";
import { MemorySourceBadges, memorySources } from "./MemorySourceBadges.js";
import { parsePatch, type PatchFile } from "./patch.js";
import { currentPendingPlan, statusLabels, type MemoryHit, type RoomDetail } from "./types.js";
import "./inspector.css";

const FileBrowser = lazy(() => import("./FileBrowser.js").then(({ FileBrowser }) => ({ default: FileBrowser })));

const widthStorageKey = "myharness.inspector.width";
const initialWidth = 408;
const minimumWidth = 320;
const tabs = [
  { id: "diff", label: "改动 Diff" },
  { id: "files", label: "文件 Files" },
  { id: "status", label: "状态与方案" },
] as const;
type Tab = typeof tabs[number]["id"];

function savedWidth() {
  try {
    const width = Number(localStorage.getItem(widthStorageKey));
    return Number.isFinite(width) && width > 0 ? width : initialWidth;
  } catch {
    return initialWidth;
  }
}

function persistWidth(width: number) {
  try { localStorage.setItem(widthStorageKey, String(width)); } catch { /* Browser storage can be disabled. */ }
}

function testSummary(command: string) {
  try {
    const parts: unknown = JSON.parse(command);
    if (Array.isArray(parts)) return parts.map((part) => typeof part === "string" && /\s/.test(part) ? JSON.stringify(part) : String(part)).join(" ");
  } catch { /* Existing text commands use their stored display value. */ }
  return command;
}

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

function DiffSourcePicker({ source, onSourceChange, hasTask, branches, branch, onBranchChange, branchesError, onRefresh, loading }: {
  source: DiffSourceKind;
  onSourceChange(source: DiffSourceKind): void;
  hasTask: boolean;
  branches?: LocalBranches;
  branch?: string;
  onBranchChange(branch: string): void;
  branchesError?: string;
  onRefresh(): void;
  loading: boolean;
}) {
  return <div className="mh-inspector-diff-source">
    <label>对比源
      <select className="field" value={source} onChange={(event) => onSourceChange(event.currentTarget.value as DiffSourceKind)}>
        <option value="task" disabled={!hasTask}>任务工作树</option>
        <option value="working_tree">主仓库未提交改动</option>
        <option value="branch">本地分支对比</option>
      </select>
    </label>
    {source === "branch" && <label>目标分支
      <select className="field" aria-label="目标分支" value={branch ?? ""} disabled={!branches?.branches.length}
        onChange={(event) => onBranchChange(event.currentTarget.value)}>
        {!branch && <option value="">{branchesError ? "读取失败" : branches ? "没有本地分支" : "读取分支中…"}</option>}
        {branches?.branches.map((name) => <option key={name} value={name}>{name}{name === branches.current ? "（当前）" : ""}</option>)}
      </select>
    </label>}
    {source !== "task" && <>
      <button type="button" className="button secondary mh-inspector-diff-refresh"
        disabled={loading || (source === "branch" && !branch && !branchesError)} onClick={onRefresh}>
        <RefreshCw size={14} aria-hidden="true" />刷新
      </button>
      <span className="mh-inspector-readonly">只读</span>
    </>}
  </div>;
}

function DiffPanel({ roomId, files, error, loading, empty, meta, scroller, roles, onComposeReview, readOnly, sourcePicker }: {
  roomId: string;
  files: PatchFile[];
  error?: string;
  loading?: boolean;
  empty: string;
  meta?: string;
  scroller: RefObject<HTMLDivElement | null>;
  roles: RoleProfile[];
  onComposeReview(text: string): void;
  readOnly: boolean;
  sourcePicker: ReactNode;
}) {
  const id = useId();
  const review = useDiffComments(roomId);
  const [view, setView] = useState<DiffView>(readDiffView);
  const [open, setOpen] = useState<Set<string>>();
  const [focusFile, setFocusFile] = useState<{ path: string }>();
  const sections = useRef(new Map<string, HTMLElement>());
  const isOpen = (path: string) => open?.has(path) ?? files[0]?.path === path;

  function changeView(next: DiffView) {
    setView(next);
    saveDiffView(next);
  }

  function showFile(path: string, opened: boolean) {
    setOpen((previous) => {
      const next = new Set(previous ?? files.slice(0, 1).map((file) => file.path));
      if (opened) next.add(path);
      else next.delete(path);
      return next;
    });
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

  const actions = readOnly ? null : <DiffReviewActions files={files} review={review} roles={roles} onCompose={onComposeReview} />;
  const header = <>
    <div className="mh-inspector-diff-toolbar">
      {sourcePicker}
      <div className="mh-inspector-view-toggle" role="group" aria-label="Diff 视图">
        <button type="button" aria-pressed={view === "unified"} title="Unified · 单栏" onClick={() => changeView("unified")}>Unified</button>
        <button type="button" aria-pressed={view === "split"} title="Split · 双栏" onClick={() => changeView("split")}>Split</button>
      </div>
    </div>
    {meta && <p className="mh-inspector-diff-meta">{meta}</p>}
    {actions}
  </>;
  if (loading) return <>{header}<p className="mh-inspector-empty" role="status">正在读取 Diff…</p></>;
  if (error) return <>{header}<p className="mh-inspector-error" role="status">{error}</p></>;
  if (!files.length) return <>{header}<p className="mh-inspector-empty">{empty}</p></>;
  return <>
    {header}
    <ul className="mh-inspector-files" aria-label="Git diff 文件">
      {files.map((file, index) => <li key={file.path}>
        <button type="button" aria-controls={`${id}-file-${index}`} onClick={() => {
          showFile(file.path, true);
          setFocusFile({ path: file.path });
        }}>
          <FileCode2 size={15} aria-hidden="true" />
          <DiffPath path={file.path} />
          <FileCounts file={file} />
        </button>
      </li>)}
    </ul>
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
            <ChevronRight size={15} aria-hidden="true" />
            <span>
              <DiffPath path={file.path} />
              {file.previousPath && <small title={file.previousPath}>原路径 {file.previousPath}</small>}
            </span>
            {file.binary && <small className="mh-inspector-binary">二进制</small>}
            <FileCounts file={file} />
          </button>
          <div id={patchId} hidden={!expanded}>
            {expanded && (file.lines.length ? <PatchView file={file} view={view} review={readOnly ? undefined : review} />
              : <p className="mh-inspector-empty">暂无可显示的补丁。</p>)}
          </div>
        </section>;
      })}
    </div>
  </>;
}

function PlanCard({ room }: { room: RoomDetail }) {
  const { plan, taskState: task } = room;
  const draft = currentPendingPlan(room);
  const summary = draft?.summary ?? plan?.summaryMd ?? task.activePlanSummary;
  if (!draft && !plan && !summary) return null;
  return <details className="mh-inspector-plan" open={draft ? true : undefined}>
    <summary><ChevronRight size={14} aria-hidden="true" /><strong>{draft ? "待采纳方案" : plan ? `Plan v${plan.version}` : "当前方案"}</strong></summary>
    {summary ? <div className="mh-inspector-plan-copy">
      <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{ a: MarkdownLink, img: ({ alt }) => alt ?? null }}>{summary}</ReactMarkdown>
    </div> : <p className="mh-inspector-empty">方案暂无摘要。</p>}
    {!draft && plan && plan.constraints.length > 0 && <div className="mh-inspector-constraints">
      <b>补充约束</b>
      <ul>{plan.constraints.map((constraint, index) => <li key={index}>{constraint}</li>)}</ul>
    </div>}
  </details>;
}

function RuntimePanel({ room, onOpenSource, deliveryActions }: { room: RoomDetail; onOpenSource(hit: MemoryHit): void; deliveryActions?: ReactNode }) {
  const { taskState: task } = room;
  const draft = currentPendingPlan(room);
  const lastAudit = room.events.findLast((event) => event.kind === "audit_verdict");
  const lastOpen = room.events.findLast((event) => event.kind === "code_snapshot");
  const audit = room.status === "auditing" ? "审计中" : task.lastAuditedTreeSha ? "已通过" :
    lastAudit && lastAudit.seq > (lastOpen?.seq ?? 0) ? "待复审" : "待审计";
  const sources = room.events.flatMap(memorySources);
  return <>
    <dl className="mh-inspector-task">
      <div><dt><Activity size={14} aria-hidden="true" /> 状态</dt><dd>{draft ? "待采纳方案" : statusLabels[room.status]}</dd></div>
      {(draft || task.planApproval) && <div><dt><ClipboardCheck size={14} aria-hidden="true" /> 方案确认</dt>
        <dd>{draft ? "等待人工采纳" : task.planApproval === "delegated" ? "本轮已放权" : "人工确认"}</dd>
      </div>}
      <div><dt><GitBranch size={14} aria-hidden="true" /> 分支</dt><dd title={task.taskBranch}>{task.taskBranch ?? "—"}</dd></div>
      {task.setup && <div><dt><Terminal size={14} aria-hidden="true" /> 环境初始化</dt>
        <dd title={task.setup.detail} data-tone={task.setup.status === "passed" ? "good" : task.setup.status === "failed" ? "danger" : undefined}>
          {{ running: "执行中", passed: "已完成", failed: "失败", interrupted: "已中断" }[task.setup.status]}
          {task.setup.exitCode !== undefined && ` · 退出 ${task.setup.exitCode}`}
        </dd>
      </div>}
      <div><dt><Terminal size={14} aria-hidden="true" /> 测试</dt>
        <dd data-tone={task.lastTestExitCode === 0 ? "good" : task.lastTestExitCode === undefined ? undefined : "danger"}>
          {task.lastTestExitCode === undefined ? "尚无结果" : `退出 ${task.lastTestExitCode}`}
        </dd>
      </div>
      <div><dt><CheckCircle2 size={14} aria-hidden="true" /> 审计</dt><dd data-tone={audit === "已通过" ? "good" : undefined}>{audit}</dd></div>
      <div><dt><GitCommitHorizontal size={14} aria-hidden="true" /> 提交</dt><dd title={task.finalCommitSha}>{task.finalCommitSha?.slice(0, 12) ?? "—"}</dd></div>
    </dl>
    <PlanCard room={room} />
    {deliveryActions}
    {task.lastTestCommand && <code className="mh-inspector-test-command">{testSummary(task.lastTestCommand)}</code>}
    {sources.some(({ sourceEventId }) => sourceEventId !== undefined) && <section className="mh-inspector-sources">
      <h3>房间引用</h3>
      <MemorySourceBadges hits={sources} onOpen={onOpenSource} />
    </section>}
  </>;
}

const checkpointTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

function TaskCheckpoints({ room, roles, busy, onRestored }: {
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

function InspectorTabs({ room, onOpenSource, onClose, roles, onComposeReview, deliveryActions, sourceRequest, busy, onRestored }: {
  deliveryActions?: ReactNode;
  room: RoomDetail;
  onOpenSource(hit: MemoryHit): void;
  onClose(): void;
  roles: RoleProfile[];
  onComposeReview(text: string): void;
  sourceRequest?: { source: DiffSourceKind; roomId: string; nonce: number };
  busy: boolean;
  onRestored?(): void;
}) {
  const id = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const tabButtons = useRef<Array<HTMLButtonElement | null>>([]);
  const [tab, setTab] = useState<Tab>("diff");
  const hasTask = !!(room.taskState.worktreePath && room.taskState.baseCommitSha);
  const [source, setSource] = useState<DiffSourceKind>(hasTask ? "task" : "working_tree");
  const [branch, setBranch] = useState<string>();
  const [branches, setBranches] = useState<LocalBranches>();
  const [branchesError, setBranchesError] = useState("");
  const [remote, setRemote] = useState<{ source: DiffSourceKind; ref?: string; value: DiffSourceResult }>();
  const [remoteError, setRemoteError] = useState("");
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteAttempt, setRemoteAttempt] = useState(0);
  const taskDiff = room.diff && "patch" in room.diff ? room.diff : undefined;
  const taskError = room.diff && "error" in room.diff ? room.diff.error : undefined;
  const remoteMatches = remote?.source === source && (source !== "branch" || remote.ref === branch);
  const activeDiff = source === "task" ? taskDiff : remoteMatches ? remote.value : undefined;
  const activeError = source === "task" ? taskError : remoteError;
  const files = useMemo(() => activeDiff ? parsePatch(activeDiff.patch, activeDiff.files) : [], [activeDiff]);
  const current = tabs.findIndex(({ id: label }) => label === tab);

  useEffect(() => {
    if (!hasTask && source === "task") setSource("working_tree");
  }, [hasTask, source]);

  useEffect(() => {
    if (!sourceRequest || sourceRequest.roomId !== room.id) return;
    if (sourceRequest.source === "task" && !hasTask) return;
    setTab("diff");
    setSource(sourceRequest.source);
  }, [sourceRequest, hasTask, room.id]);

  useEffect(() => {
    if (source !== "branch" || branches) return;
    const controller = new AbortController();
    setBranchesError("");
    void api<LocalBranches>(workspacePath(room.workspaceId) + "/branches", { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setBranches(value); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setBranchesError(errorText(error)); });
    return () => controller.abort();
  }, [source, branches, room.workspaceId, remoteAttempt]);

  useEffect(() => {
    if (source !== "branch" || branch || !branches) return;
    const candidate = branches.branches.find((name) => name !== branches.current && name !== branches.defaultBranch)
      ?? branches.branches.find((name) => name !== branches.current) ?? branches.branches[0];
    if (candidate) setBranch(candidate);
  }, [source, branch, branches]);

  useEffect(() => {
    if (source === "task") {
      setRemote(undefined);
      setRemoteError("");
      setRemoteLoading(false);
      return;
    }
    if (source === "branch" && !branch) {
      setRemote(undefined);
      setRemoteError("");
      setRemoteLoading(false);
      return;
    }
    const controller = new AbortController();
    setRemoteLoading(true);
    setRemoteError("");
    const query = new URLSearchParams({ source });
    if (source === "branch" && branch) query.set("ref", branch);
    void api<DiffSourceResult>(roomPath(room.id) + "/diffs?" + query, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setRemote({ source, ref: branch, value });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setRemote(undefined);
          setRemoteError(errorText(error));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setRemoteLoading(false);
      });
    return () => controller.abort();
  }, [room.id, source, branch, remoteAttempt]);

  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [tab, source, branch]);

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const next = offset ? (index + tabs.length + offset) % tabs.length
      : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault();
    setTab(tabs[next]!.id);
    tabButtons.current[next]?.focus();
  }

  const sourceMeta = source === "task"
    ? room.taskState.baseCommitSha ? `${room.taskState.baseCommitSha.slice(0, 12)} → 任务工作区` : undefined
    : source === "working_tree" ? "HEAD → 主仓库工作区"
    : branch ? `${branches?.defaultBranch ?? "HEAD"}...${branch}` : undefined;
  const empty = source === "task" ? (hasTask ? "任务工作区暂无改动" : "房间还没有任务工作树")
    : source === "working_tree" ? "主仓库没有未提交改动"
    : branch ? "所选分支没有可显示的差异" : "选择一个本地分支进行对比";
  const sourcePicker = <>
    <DiffSourcePicker source={source} onSourceChange={setSource} hasTask={hasTask}
      branches={branches} branch={branch} onBranchChange={setBranch} branchesError={branchesError}
      loading={remoteLoading} onRefresh={() => setRemoteAttempt((attempt) => attempt + 1)} />
    {source === "task" && hasTask && tab === "diff" && <TaskCheckpoints room={room} roles={roles} busy={busy} onRestored={onRestored} />}
  </>;

  return <>
    <div className="mh-inspector-bar">
      <div className="mh-inspector-tabs" role="tablist" aria-label="检视台分类">
        {tabs.map(({ id: value, label }, index) => <button key={value} type="button" role="tab"
          id={`${id}-tab-${value}`} aria-controls={`${id}-panel-${value}`} aria-selected={tab === value} tabIndex={tab === value ? 0 : -1}
          onClick={() => setTab(value)} onKeyDown={(event) => navigateTabs(event, index)}
          ref={(node) => { tabButtons.current[index] = node; }}>
          {label}
          {value === "diff" && <small>{files.length}</small>}
        </button>)}
      </div>
      <button type="button" className="icon-button mh-inspector-close" aria-label="收起检视台" title="收起检视台" onClick={onClose}>
        <PanelRightClose size={17} aria-hidden="true" />
      </button>
    </div>
    <div className="mh-inspector-scroll" ref={scroller}>
      {tabs.map(({ id: value }, index) => <div key={value} hidden={index !== current} role="tabpanel"
        className="mh-inspector-content" id={`${id}-panel-${value}`} aria-labelledby={`${id}-tab-${value}`}>
        {value === "diff" && <DiffPanel key={source === "branch" ? "branch:" + (branch ?? "") : source}
          roomId={room.id} files={files} error={activeError} loading={source !== "task" && remoteLoading}
          empty={empty} meta={sourceMeta} scroller={scroller} roles={roles} onComposeReview={onComposeReview}
          readOnly={source !== "task"} sourcePicker={sourcePicker} />}
        {value === "files" && index === current && <Suspense fallback={<p className="mh-inspector-empty" role="status">正在打开文件浏览器…</p>}>
          <FileBrowser room={room} />
        </Suspense>}
        {value === "status" && index === current && <RuntimePanel room={room} onOpenSource={onOpenSource} deliveryActions={deliveryActions} />}
      </div>)}
    </div>
  </>;
}

export function Inspector({ room, onClose, onRevert, onOpenSource, busy, roles, onComposeReview, deliveryActions, sourceRequest, onRestored }: {
  deliveryActions?: ReactNode;
  room: RoomDetail;
  onClose(): void;
  onRevert(expected: GitSnapshot): void;
  onOpenSource(hit: MemoryHit): void;
  busy: boolean;
  roles: RoleProfile[];
  onComposeReview(text: string): void;
  sourceRequest?: { source: DiffSourceKind; roomId: string; nonce: number };
  onRestored?(): void;
}) {
  const [requestedWidth, setRequestedWidth] = useState(savedWidth);
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const [resizing, setResizing] = useState(false);
  const drag = useRef<{ pointerId: number; x: number; start: number; current: number } | undefined>(undefined);
  const maximumWidth = Math.max(minimumWidth, Math.floor(viewport * 0.65));
  const clamp = (value: number) => Math.max(minimumWidth, Math.min(maximumWidth, Math.round(value)));
  const width = clamp(requestedWidth);
  const stopped = !room.hasActiveJob && (room.status === "paused" || room.status === "idle" && heldWriterTarget(room))
    ? room.taskState.stoppedSnapshot : undefined;

  useEffect(() => {
    const update = () => setViewport(window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  function beginResize(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointerId: event.pointerId, x: event.clientX, start: width, current: width };
    setResizing(true);
  }

  function moveResize(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    active.current = clamp(active.start + active.x - event.clientX);
    setRequestedWidth(active.current);
  }

  function endResize(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    drag.current = undefined;
    setResizing(false);
    persistWidth(active.current);
  }

  function resizeWithKeys(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 48 : 16;
    const next = event.key === "ArrowLeft" ? width + step : event.key === "ArrowRight" ? width - step
      : event.key === "Home" ? minimumWidth : event.key === "End" ? maximumWidth : undefined;
    if (next === undefined) return;
    event.preventDefault();
    const value = clamp(next);
    setRequestedWidth(value);
    persistWidth(value);
  }

  return <aside className="mh-inspector" aria-label="检视台" data-resizing={resizing}
    style={{ "--mh-inspector-width": `${width}px` } as CSSProperties}>
    <div className="mh-inspector-resize" role="separator" tabIndex={0} aria-label="调整检视台宽度"
      aria-orientation="vertical" aria-valuemin={minimumWidth} aria-valuemax={maximumWidth} aria-valuenow={width}
      onPointerDown={beginResize} onPointerMove={moveResize} onPointerUp={endResize} onPointerCancel={endResize}
      onLostPointerCapture={endResize} onKeyDown={resizeWithKeys} />
    <InspectorTabs key={room.id} room={room} onClose={onClose} onOpenSource={onOpenSource} roles={roles}
      onComposeReview={onComposeReview} deliveryActions={deliveryActions} sourceRequest={sourceRequest} busy={busy} onRestored={onRestored} />
    {stopped && <div className="mh-inspector-footer">
      <button type="button" className="button secondary" disabled={busy} onClick={() => onRevert(stopped)}>
        <Undo2 size={16} aria-hidden="true" />退回本轮修改前
      </button>
    </div>}
  </aside>;
}
