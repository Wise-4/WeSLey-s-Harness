import { BookOpen, ChevronRight, FileCode2, Files, GitBranch, GitCompareArrows, History, ListTree, PanelRightClose, RefreshCw, Search, Undo2 } from "lucide-react";
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { parsePatch, type PatchFile, type DiffSourceKind, type DiffSourceResult, type ExecutionNode, type GitSnapshot, type LocalBranches, type RoleProfile, type TaskCheckpoint } from "@myharness/shared";
import { api, errorText, roomPath, workspacePath } from "./api.js";
import { DiffReviewActions, PatchView, PersistentDiffReview, useDiffComments, usePersistentDiffReview, type DiffView } from "./DiffReview.js";
import { AgentHistory, ExecutionTree, NodeDetails, ParticipantDetails, roomParticipants, Verification } from "./LiveStage.js";
import { MemorySourceBadges, memorySources } from "./MemorySourceBadges.js";
import { readPreference, savePreference } from "./preferences.js";
import { type MemorySource, type MessageDraft, type RoomDetail, type Workspace } from "./types.js";
import { RoomProgress } from "./RoomProgress.js";
import type { ProposalView } from "./use-proposal.js";
import { useRoomDirectory } from "./use-room-directory.js";
import type { WorkMilestone } from "@myharness/shared";
import "./inspector.css";

const FileBrowser = lazy(() => import("./FileBrowser.js").then(({ FileBrowser }) => ({ default: FileBrowser })));

const MemoryWorkspace = lazy(() => import("./Memory.js").then(({ MemoryWorkspace }) => ({ default: MemoryWorkspace })));

export interface StageRequest { roomId: string; source?: DiffSourceKind; nodeId?: string; progress?: boolean; memory?: boolean; records?: boolean }

const widthStorageKey = "myharness.inspector.width";
const chatWidthKey = "myharness.conversation.width";
const viewStorageKey = "myharness.diff.view";
const minimumWidth = 340;
const tabs = [
  { id: "progress", label: "进展", Icon: ListTree },
  { id: "records", label: "记录", Icon: History },
  { id: "diff", label: "变更", Icon: GitCompareArrows },
  { id: "files", label: "文件", Icon: Files },
  { id: "memory", label: "记忆", Icon: BookOpen },
] as const;
type Tab = typeof tabs[number]["id"];

function savedWidth(key: string): number | undefined {
  const width = Number(readPreference(key));
  return Number.isFinite(width) && width > 0 ? width : undefined;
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

const diffSources: Array<{ id: DiffSourceKind; label: string; title: string }> = [
  { id: "task", label: "任务", title: "任务工作树改动（支持批注）" },
  { id: "working_tree", label: "工作区", title: "主仓库未提交改动（只读）" },
  { id: "branch", label: "分支", title: "本地分支三点对比（只读）" },
];

function DiffSourcePicker({ source, onSourceChange, hasTask, branches, branch, onBranchChange, branchesError, onRefresh, loading,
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

function DiffPanel({ files, error, loading, empty, meta, scroller, actions, review, sourcePicker, children }: {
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

function LazyStageDiff({ path, label, revision, scroller }: {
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

interface StageProps {
  onTop?(host: HTMLDivElement | null): void;
  onRecords?(host: HTMLDivElement | null): void;
  notices?: ReactNode;
  terminal?: ReactNode;
  workspaces?: Workspace[];
  plan: ProposalView;
  onSend(draft: MessageDraft): Promise<void>;
  onResume(): void;
  onEndTask(): void;
  onDiffVisible(visible: boolean): void;
  onDelivery?(): void;
  archived?: boolean;
  deliveryActions?: ReactNode;
  room: RoomDetail;
  onOpenSource(hit: MemorySource): void;
  onLocateEvent(id: number): void;
  onOpenMemory(): void;
  onModel(roleId: string): void;
  onClose(): void;
  roles: RoleProfile[];
  onComposeReview(text: string): void;
  stageRequest?: StageRequest;
  busy: boolean;
  onRestored?(): void;
}

const noNodes: ExecutionNode[] = [];

function InspectorTabs({ room, workspaces, archived = room.archivedAt != null, onLocateEvent, onOpenSource, onOpenMemory, onModel, onClose, roles, onComposeReview,
  deliveryActions, stageRequest, busy, onRestored, onSend, onResume, onEndTask, onDiffVisible, onDelivery, plan, notices, onTop, onRecords }: StageProps) {
  const id = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const tabButtons = useRef<Array<HTMLButtonElement | null>>([]);
  const [view, setView] = useState<Tab | { nodeId: string; roleId?: string } | { roleId: string }>(tabs[0].id);
  // 从记忆跳到本房间证据后仍可返回原来的编辑区和撤销回执。
  const [memoryOpened, setMemoryOpened] = useState(false);
  useEffect(() => { if (view === "memory") setMemoryOpened(true); }, [view]);
  const { taskState: task } = room;
  const organization = task.organization;
  const nodes = organization?.nodes ?? noNodes;
  const participants = useMemo(() => roomParticipants(room, roles), [room.agentParticipants, room.liveTurns, roles]);
  const taskRoles = useMemo(() => new Set(nodes.map(({ roleId }) => roleId)), [nodes]);
  const selectedNode = typeof view === "string" ? undefined : "nodeId" in view ? nodes.find((node) => node.id === view.nodeId) : undefined;
  const selectedParticipant = typeof view === "string" || selectedNode
    ? undefined : participants.find((participant) => participant.roleId === view.roleId);
  const tab = typeof view === "string" ? view : selectedNode || selectedParticipant ? undefined : tabs[0].id;
  const [timelineTask, setTimelineTask] = useState<number>();
  const candidateCount = room.pendingMemoryCount ?? 0;
  const timeline = timelineTask !== undefined && timelineTask === task.taskSourceEventId;
  const milestones = useRoomDirectory<WorkMilestone>(
    tab === "progress" && timeline ? room.id : undefined, room.events.at(-1)?.id, timeline, task.taskSourceEventId,
  );
  const positions = useRef({ tasks: 0, timeline: 0 });
  const section = timeline ? "timeline" : "tasks";
  const previewId = room.liveTurns.find(turn => turn.handoff)?.handoff?.preparedEventId;
  useLayoutEffect(() => {
    if (previewId && scroller.current) scroller.current.scrollTop = 0;
  }, [previewId]);
  useLayoutEffect(() => {
    positions.current = { tasks: 0, timeline: 0 };
  }, [task.taskSourceEventId]);
  useEffect(() => {
    onDiffVisible(tab === "diff");
    return () => onDiffVisible(false);
  }, [tab, onDiffVisible]);
  const hasTask = !!(task.worktreePath && task.baseCommitSha);
  const projects = room.projects ?? [];
  const [preferredSource, setSource] = useState<DiffSourceKind>();
  const source = preferredSource && (preferredSource !== "task" || hasTask) ? preferredSource : hasTask ? "task" : "working_tree";
  const [projectRoot, setProjectRoot] = useState<string | undefined>(room.projectRoot ?? projects[0]?.repoRoot);
  const [branch, setBranch] = useState<string>();
  const [branches, setBranches] = useState<LocalBranches>();
  const [branchesError, setBranchesError] = useState("");
  const [remote, setRemote] = useState<{ source: DiffSourceKind; ref?: string; taskStamp?: string; project?: string; value: DiffSourceResult }>();
  const [remoteError, setRemoteError] = useState("");
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteAttempt, setRemoteAttempt] = useState(0);
  function changeProject(project: string) {
    setProjectRoot(project);
    setBranches(undefined);
    setBranch(undefined);
    setRemote(undefined);
    setRemoteError("");
  }
  const legacyReview = useDiffComments(room.id);
  const taskDiff = room.diff && "patch" in room.diff ? room.diff : undefined;
  const taskError = room.diff && "error" in room.diff ? room.diff.error : undefined;
  const taskVersionId = taskDiff?.review?.id;
  const taskStamp = [archived, task.taskBranch, task.mandateEpoch, task.finalCommitSha, room.status, room.hasActiveJob, taskVersionId].join(":");
  const requestTaskStamp = source === "task" ? taskStamp : undefined;
  const remoteMatches = remote?.source === source && remote.taskStamp === requestTaskStamp && (source !== "branch" || remote.ref === branch) &&
    (source === "task" || remote.project === projectRoot);
  const activeDiff = remoteMatches ? remote.value : source === "task" ? taskDiff : undefined;
  const activeError = remoteError || (source === "task" && !remoteMatches ? taskError : undefined);
  const version = source === "task" && !activeError ? activeDiff?.review : undefined;
  const reviewRefresh = [task.mandateEpoch, task.finalCommitSha, room.status, remoteAttempt].join(":");
  const persistentReview = usePersistentDiffReview(room.id, version, tab === "diff", reviewRefresh);
  const files = useMemo(() => tab === "diff" && activeDiff ? parsePatch(activeDiff.patch, activeDiff.files) : [], [tab, activeDiff]);
  const sources = useMemo(() => tab === "memory" ? room.events.flatMap(memorySources) : [], [tab, room.events]);
  const memoryActivity = room.events.findLast(({ kind }) => kind === "memory.updated" || kind === "memory.undone")?.id;

  useEffect(() => {
    if (stageRequest?.roomId !== room.id) return;
    setView(stageRequest.nodeId ? { nodeId: stageRequest.nodeId } : stageRequest.records ? "records"
      : stageRequest.progress ? "progress" : stageRequest.memory ? "memory" : "diff");
    if (stageRequest.progress) {
      setTimelineTask(undefined);
      positions.current.tasks = 0;
      if (scroller.current) scroller.current.scrollTop = 0;
    }
    if (stageRequest.source) setSource(stageRequest.source);
  }, [stageRequest, room.id]);

  useEffect(() => {
    if (tab !== "diff" || source !== "branch" || branches) return;
    const controller = new AbortController();
    setBranchesError("");
    void api<LocalBranches>(workspacePath(room.workspaceId) + "/branches" + (projectRoot ? "?" + new URLSearchParams({ project: projectRoot }) : ""), { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setBranches(value); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setBranchesError(errorText(error)); });
    return () => controller.abort();
  }, [tab, source, branches, room.workspaceId, remoteAttempt, projectRoot]);

  useEffect(() => {
    if (source !== "branch" || branch || !branches) return;
    const candidate = branches.branches.find((name) => name !== branches.current && name !== branches.defaultBranch)
      ?? branches.branches.find((name) => name !== branches.current) ?? branches.branches[0];
    if (candidate) setBranch(candidate);
  }, [source, branch, branches]);

  useEffect(() => {
    if (tab !== "diff") return;
    if ((source === "task" && (!hasTask || taskVersionId)) || (source === "branch" && !branch)) {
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
    if (source !== "task" && projectRoot) query.set("project", projectRoot);
    void api<DiffSourceResult>(roomPath(room.id) + "/diffs?" + query, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setRemote({ source, ref: branch, taskStamp: requestTaskStamp, project: projectRoot, value });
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
  }, [room.id, tab, source, branch, hasTask, taskVersionId, requestTaskStamp, remoteAttempt, projectRoot]);

  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = tab === "progress" ? positions.current[section] : 0;
  }, [tab, section, task.taskSourceEventId, selectedNode?.id, selectedParticipant?.roleId, source, branch]);

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const next = offset ? (index + tabs.length + offset) % tabs.length
      : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault();
    setView(tabs[next]!.id);
    tabButtons.current[next]?.focus();
  }

  const sourceMeta = source === "task"
    ? room.taskState.baseCommitSha ? `${room.taskState.baseCommitSha.slice(0, 8)} → 任务` : undefined
    : source === "working_tree" ? "HEAD → 工作区"
    : branch ? `${branches?.defaultBranch ?? "HEAD"}...${branch}` : undefined;
  const empty = source === "task" ? (hasTask ? "任务工作区暂无改动" : "房间还没有任务工作树")
    : source === "working_tree" ? "主仓库没有未提交改动"
    : branch ? "所选分支没有可显示的差异" : "选择一个本地分支进行对比";
  return <>
    <div className="mh-inspector-bar">
      <div className="mh-inspector-tabs" role="tablist" aria-label="工作舞台">
        {tabs.map(({ id: value, label, Icon }, index) => <button key={value} type="button" role="tab"
          id={`${id}-tab-${value}`} aria-controls={`${id}-panel-${value}`} aria-selected={tab === value}
          tabIndex={(tab ?? tabs[0].id) === value ? 0 : -1}
          onClick={() => setView(value)} onKeyDown={(event) => navigateTabs(event, index)}
          ref={(node) => { tabButtons.current[index] = node; }}>
          <Icon size={15} aria-hidden="true" />{label}
          {value === "memory" && candidateCount > 0 && <small className="mh-candidate-count" aria-label={candidateCount + " 项待确认"}>{candidateCount}</small>}
        </button>)}
      </div>
      <button type="button" className="icon-button mh-inspector-close" aria-label="收起工作舞台" title="收起工作舞台" onClick={onClose}>
        <PanelRightClose size={17} aria-hidden="true" />
      </button>
    </div>
    {(selectedNode || selectedParticipant) && <ExecutionTree nodes={nodes} roles={roles} updatedAt={room.updatedAt} selectedId={selectedNode?.id}
      onSelect={(nodeId) => setView({ nodeId, roleId: nodes.find(({ id }) => id === nodeId)?.roleId })}
      participants={participants.filter(({ roleId }) => !taskRoles.has(roleId) || roleId === selectedParticipant?.roleId)}
      selectedParticipantId={selectedParticipant?.roleId} onSelectParticipant={(roleId) => setView({ roleId })} />}
    <div className="mh-inspector-scroll" data-tab={tab} ref={scroller} onScroll={tab === "progress"
      ? event => { positions.current[section] = event.currentTarget.scrollTop; } : undefined}>
      <div className="mh-work-top" hidden={tab !== "progress" && !room.liveTurns.length && !room.queue?.length && !organization?.decision} ref={onTop} />
      {tabs.map(({ id: value }) => <div key={value} hidden={tab !== value} role="tabpanel"
        className="mh-inspector-content" data-panel={value} id={`${id}-panel-${value}`} aria-labelledby={`${id}-tab-${value}`}>
        {value === "progress" && notices}
        {tab === "records" && value === "records" && <div className="mh-work-records" ref={onRecords} />}
        {tab === "progress" && value === "progress" && <>
          <RoomProgress room={room} plan={plan} onEndTask={onEndTask} roles={roles} busy={busy} onModel={onModel} onSend={onSend} onResume={onResume}
            onRecords={() => setView("records")}
            timeline={timeline} milestones={milestones} onTimeline={show => setTimelineTask(show ? task.taskSourceEventId : undefined)}
            onLocateEvent={onLocateEvent} onDiff={() => setView("diff")} onDelivery={onDelivery}
            onNode={node => setView({ nodeId: node.id, roleId: node.roleId })}
            onParticipant={roleId => {
              const node = nodes.find(item => item.roleId === roleId && item.tier !== "subagent");
              if (participants.some(item => item.roleId === roleId)) setView({ roleId });
              else if (node) setView({ nodeId: node.id, roleId });
              else onModel(roleId);
            }} />
          {!!(nodes.length || participants.length) && <details className="mh-progress-history">
            <summary>执行树与历史</summary>
            <ExecutionTree nodes={nodes} roles={roles} updatedAt={room.updatedAt}
              participants={participants.filter(p => !taskRoles.has(p.roleId))}
              onSelect={nodeId => setView({ nodeId })} onSelectParticipant={roleId => setView({ roleId })} />
          </details>}
        </>}
        {tab === "diff" && value === "diff" && <DiffPanel key={(source === "branch" ? "branch:" + (branch ?? "") : source) + ":" + (source === "task" ? "task" : projectRoot ?? "")}
          files={files} error={activeError} loading={remoteLoading && !activeDiff}
          empty={empty} meta={sourceMeta} scroller={scroller}
          actions={<>
            <PersistentDiffReview archived={archived} review={persistentReview} version={version} files={files} taskBranch={task.taskBranch}
              busy={busy || room.status !== "idle" || task.finalCommitSha !== version?.head ||
                !!room.hasActiveJob || !!room.queue?.length || remoteLoading} onLocateEvent={onLocateEvent} />
            {source === "task" && !archived && <DiffReviewActions files={files} review={legacyReview} onCompose={onComposeReview}
              showAll={!!persistentReview.draft} stale={!!version && (!version.dispatchable || version.head !== task.finalCommitSha)} />}
          </>}
          review={source === "task" && !archived ? persistentReview.draft ?? legacyReview : undefined} sourcePicker={<DiffSourcePicker source={source} onSourceChange={setSource} hasTask={hasTask}
            projects={projects} projectRoot={projectRoot} onProjectChange={changeProject}
            branches={branches} branch={branch} onBranchChange={setBranch} branchesError={branchesError}
            loading={remoteLoading} onRefresh={() => {
              setRemoteAttempt((attempt) => attempt + 1);
              if (source === "task" && taskVersionId) onRestored?.();
            }} />}>
          <section className="mh-stage-delivery" aria-label="本地交付">
            {(task.taskBranch || task.finalCommitSha || task.setup) && <div className="mh-stage-delivery-meta">
              <span>任务交付</span>
              {task.taskBranch && <code title={task.taskBranch}>{task.taskBranch}</code>}
              {task.finalCommitSha && <code title={task.finalCommitSha}>{task.finalCommitSha.slice(0, 12)}</code>}
              {task.setup && <span title={task.setup.detail}>
                环境初始化 · {{ running: "执行中", passed: "通过", failed: "失败", interrupted: "已中断" }[task.setup.status]}
              </span>}
            </div>}
            <Verification evidence={organization?.evidence} />
            {hasTask && <TaskCheckpoints room={room} roles={roles} busy={busy} onRestored={onRestored} />}
            {deliveryActions}
          </section>
        </DiffPanel>}
        {value === "files" && tab === value && <Suspense fallback={<p className="mh-inspector-empty" role="status">正在打开文件浏览器…</p>}>
          <FileBrowser room={room} />
        </Suspense>}
        {value === "memory" && (memoryOpened || tab === value) && <>
          <Suspense fallback={<p className="mh-inspector-empty" role="status">正在打开记忆档案…</p>}>
            <MemoryWorkspace workspaceId={room.workspaceId} roomId={room.id} workspaces={workspaces} archived={archived}
              activityId={memoryActivity} latestEventId={room.events.at(-1)?.id} onOpen={onOpenSource} candidateCount={candidateCount} />
          </Suspense>
          <button type="button" className="button secondary mh-stage-memory-search" onClick={onOpenMemory}>
            <Search size={14} aria-hidden="true" />搜索项目记忆
          </button>
          {sources.some(({ sourceEventId }) => sourceEventId !== undefined) && <section className="mh-inspector-sources">
            <h3>房间引用</h3>
            <MemorySourceBadges hits={sources} onOpen={onOpenSource} />
          </section>}
        </>}
      </div>)}
      {selectedNode && organization && <div key={selectedNode.id} className="mh-inspector-content">
        <NodeDetails node={selectedNode} role={roles.find(({ id }) => id === selectedNode.roleId)}
          organization={organization} updatedAt={room.updatedAt} onModel={onModel} />
        {selectedNode.tier === "subagent" && (selectedNode.worktree || selectedNode.commit) && <LazyStageDiff
          path={roomPath(room.id) + "/nodes/" + encodeURIComponent(selectedNode.id) + "/diff"}
          label="子任务 Diff" revision={selectedNode.commit ?? selectedNode.status} scroller={scroller} />}
        <AgentHistory onLocateEvent={onLocateEvent} room={room} roleId={selectedNode.roleId} node={selectedNode} renderDiff={(path, label) =>
          <LazyStageDiff path={path} label={label} scroller={scroller} />} />
      </div>}
      {selectedParticipant && <div key={"participant:" + selectedParticipant.roleId} className="mh-inspector-content">
        <ParticipantDetails participant={selectedParticipant} updatedAt={room.updatedAt} onModel={onModel} />
        <AgentHistory onLocateEvent={onLocateEvent} room={room} roleId={selectedParticipant.roleId} renderDiff={(path, label) =>
          <LazyStageDiff path={path} label={label} scroller={scroller} />} />
      </div>}
    </div>
  </>;
}

export function Inspector({ onRevert, collapsedSidebar, chatRight = false, ...props }: StageProps & {
  chatRight?: boolean;
  onRevert(expected: GitSnapshot): void;
  collapsedSidebar: boolean;
}) {
  const { room, busy } = props;
  const [requestedWidth, setRequestedWidth] = useState(() => savedWidth(widthStorageKey));
  const [chatWidth, setChatWidth] = useState(() => savedWidth(chatWidthKey));
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const [resizing, setResizing] = useState(false);
  const drag = useRef<{ pointerId: number; x: number; start: number; current: number } | undefined>(undefined);
  const remaining = viewport - (collapsedSidebar ? 0 : 260) - 360;
  const maximumWidth = Math.max(minimumWidth, Math.min(remaining, Math.floor(viewport * 0.66)));
  const clamp = (value: number) => Math.max(minimumWidth, Math.min(maximumWidth, Math.round(value)));
  const width = clamp(chatRight ? chatWidth ?? Math.min(620, viewport * .345) : requestedWidth ?? Math.min(520, viewport * .32));
  const resize = chatRight ? setChatWidth : setRequestedWidth;
  const key = chatRight ? chatWidthKey : widthStorageKey;
  const stopped = !room.hasActiveJob && (room.status === "paused" || room.status === "idle")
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
    resize(active.current);
  }

  function endResize(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    drag.current = undefined;
    setResizing(false);
    savePreference(key, active.current);
  }

  function resizeWithKeys(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 48 : 16;
    const next = event.key === "ArrowLeft" ? width + step : event.key === "ArrowRight" ? width - step
      : event.key === "Home" ? minimumWidth : event.key === "End" ? maximumWidth : undefined;
    if (next === undefined) return;
    event.preventDefault();
    const value = clamp(next);
    resize(value);
    savePreference(key, value);
  }

  return <aside className="mh-inspector" aria-label="活体工作舞台" data-resizing={resizing}
    style={{ "--mh-inspector-width": `${width}px` } as CSSProperties}>
    <div className="mh-inspector-resize" role="separator" tabIndex={0} aria-label={chatRight ? "调整对话宽度" : "调整工作舞台宽度"}
      aria-orientation="vertical" aria-valuemin={minimumWidth} aria-valuemax={maximumWidth} aria-valuenow={width}
      onPointerDown={beginResize} onPointerMove={moveResize} onPointerUp={endResize} onPointerCancel={endResize}
      onLostPointerCapture={endResize} onKeyDown={resizeWithKeys} />
    <InspectorTabs key={room.id} {...props} />
    {props.terminal}
    {stopped && <div className="mh-inspector-footer">
      <button type="button" className="button secondary" disabled={busy} onClick={() => onRevert(stopped)}>
        <Undo2 size={16} aria-hidden="true" />退回本轮修改前
      </button>
    </div>}
  </aside>;
}
