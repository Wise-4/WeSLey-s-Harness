import { BookOpen, Files, GitCompareArrows, History, ListTree, PanelRightClose, Search, Undo2 } from "lucide-react";
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { parsePatch, type DiffSourceKind, type DiffSourceResult, type ExecutionNode, type GitSnapshot, type LocalBranches, type RoleProfile } from "@myharness/shared";
import { api, errorText, roomPath, workspacePath } from "../shared/api.js";
import { PersistentDiffReview, usePersistentDiffReview } from "./DiffReview.js";
import { AgentHistory, ExecutionTree, NodeDetails, ParticipantDetails, roomParticipants, Verification } from "./LiveStage.js";
import { DiffPanel, DiffSourcePicker, LazyStageDiff, TaskCheckpoints } from "./InspectorDiff.js";
import { MemorySourceBadges, memorySources } from "../memory/MemorySourceBadges.js";
import { readPreference, savePreference } from "../shared/preferences.js";
import { isFolderRoom, type MemorySource, type MessageDraft, type RoomDetail, type Workspace } from "../shared/types.js";
import { RoomProgress } from "./RoomProgress.js";
import type { ProposalView } from "../shared/use-proposal.js";
import { useRoomDirectory } from "../shared/use-room-directory.js";
import type { WorkMilestone } from "@myharness/shared";
import "../styles/inspector.css";

const FileBrowser = lazy(() => import("./FileBrowser.js").then(({ FileBrowser }) => ({ default: FileBrowser })));

const MemoryWorkspace = lazy(() => import("../memory/Memory.js").then(({ MemoryWorkspace }) => ({ default: MemoryWorkspace })));

export interface StageRequest { roomId: string; source?: DiffSourceKind; nodeId?: string; progress?: boolean; memory?: boolean; records?: boolean }

const widthStorageKey = "myharness.inspector.width";
const chatWidthKey = "myharness.conversation.width";
const minimumWidth = 340;
const allTabs = [
  { id: "progress", label: "进展", Icon: ListTree },
  { id: "records", label: "记录", Icon: History },
  { id: "diff", label: "变更", Icon: GitCompareArrows },
  { id: "files", label: "文件", Icon: Files },
  { id: "memory", label: "记忆", Icon: BookOpen },
] as const;
const folderTabs = allTabs.filter(tab => tab.id !== "diff");
type Tab = typeof allTabs[number]["id"];

function savedWidth(key: string): number | undefined {
  const width = Number(readPreference(key));
  return Number.isFinite(width) && width > 0 ? width : undefined;
}

interface StageProps {
  workTop?: ReactNode;
  workRecords?: ReactNode;
  onRecordsVisible?(open: boolean): void;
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
  stageRequest?: StageRequest;
  busy: boolean;
  onRestored?(): void;
}

const noNodes: ExecutionNode[] = [];

function InspectorTabs({ room, workspaces, archived = room.archivedAt != null, onLocateEvent, onOpenSource, onOpenMemory, onModel, onClose, roles,
  deliveryActions, stageRequest, busy, onRestored, onSend, onResume, onEndTask, onDiffVisible, onDelivery, plan, notices,
  workTop, workRecords, onRecordsVisible }: StageProps) {
  const id = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const folder = isFolderRoom(room);
  const tabs = folder ? folderTabs : allTabs;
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
  const recordsVisible = tab === "records";
  const onRecordsVisibleRef = useRef(onRecordsVisible);
  onRecordsVisibleRef.current = onRecordsVisible;
  const reportedRecordsVisible = useRef<boolean | undefined>(undefined);
  useLayoutEffect(() => {
    if (reportedRecordsVisible.current === recordsVisible) return;
    reportedRecordsVisible.current = recordsVisible;
    onRecordsVisibleRef.current?.(recordsVisible);
  }, [recordsVisible]);
  useLayoutEffect(() => () => {
    if (!reportedRecordsVisible.current) return;
    reportedRecordsVisible.current = false;
    onRecordsVisibleRef.current?.(false);
  }, []);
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
  const projects = (room.projects ?? []).filter(project => project.defaultBranch);
  const [preferredSource, setSource] = useState<DiffSourceKind>();
  const source = preferredSource && (preferredSource !== "task" || hasTask) ? preferredSource : hasTask ? "task" : "working_tree";
  const [projectRoot, setProjectRoot] = useState<string | undefined>(room.projectRoot ?? projects[0]?.repoRoot);
  const [branch, setBranch] = useState<string>();
  const [branches, setBranches] = useState<LocalBranches>();
  const [branchesError, setBranchesError] = useState("");
  const [remote, setRemote] = useState<{ source: DiffSourceKind; ref?: string; taskStamp?: string; taskDiffGeneration?: number; project?: string;
    value?: DiffSourceResult; error?: string }>();
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteAttempt, setRemoteAttempt] = useState(0);
  function changeProject(project: string) {
    setProjectRoot(project);
    setBranches(undefined);
    setBranch(undefined);
    setRemote(undefined);
  }
  const taskDiff = room.diff && "patch" in room.diff ? room.diff : undefined;
  const taskError = room.diff && "error" in room.diff ? room.diff.error : undefined;
  const taskDiffRef = useRef<typeof taskDiff>(undefined);
  const taskDiffGenerationRef = useRef(0);
  if (taskDiffRef.current !== taskDiff) {
    if (taskDiff) taskDiffGenerationRef.current += 1;
    taskDiffRef.current = taskDiff;
  }
  const taskDiffGeneration = taskDiffGenerationRef.current;
  const taskIdentity = [archived, task.taskBranch, task.worktreePath, task.baseCommitSha, task.mandateEpoch, task.finalCommitSha,
    room.status, room.hasActiveJob].join(":");
  const requestTaskStamp = source === "task" ? taskIdentity : undefined;
  const remoteMatches = remote?.source === source && remote.taskStamp === requestTaskStamp && (source !== "branch" || remote.ref === branch) &&
    (source === "task" || remote.project === projectRoot) &&
    (source !== "task" || remote.taskDiffGeneration === taskDiffGeneration);
  const activeDiff = remoteMatches ? remote.value : source === "task" ? taskDiff : undefined;
  const activeError = remoteMatches ? remote.error : source === "task" ? taskError : undefined;
  const version = source === "task" && !activeError ? activeDiff?.review : undefined;
  const reviewRefresh = [task.mandateEpoch, task.finalCommitSha, room.status, remoteAttempt].join(":");
  const persistentReview = usePersistentDiffReview(room.id, version, tab === "diff", reviewRefresh);
  const files = useMemo(() => tab === "diff" && activeDiff ? parsePatch(activeDiff.patch, activeDiff.files) : [], [tab, activeDiff]);
  const sources = useMemo(() => tab === "memory" ? room.events.flatMap(memorySources) : [], [tab, room.events]);
  const memoryActivity = room.events.findLast(({ kind }) => kind === "memory.updated" || kind === "memory.undone")?.id;

  useEffect(() => {
    if (stageRequest?.roomId !== room.id) return;
    setView(stageRequest.nodeId ? { nodeId: stageRequest.nodeId } : stageRequest.records ? "records"
      : stageRequest.progress ? "progress" : stageRequest.memory ? "memory" : folder ? "files" : "diff");
    if (stageRequest.progress) {
      setTimelineTask(undefined);
      positions.current.tasks = 0;
      if (scroller.current) scroller.current.scrollTop = 0;
    }
    if (stageRequest.source) setSource(stageRequest.source);
  }, [stageRequest, room.id, folder]);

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
    if (tab !== "diff") {
      setRemoteLoading(false);
      return;
    }
    if ((source === "task" && !hasTask) || (source === "branch" && !branch)) {
      setRemote(undefined);
      setRemoteLoading(false);
      return;
    }
    const controller = new AbortController();
    const requestStamp = requestTaskStamp;
    const requestGeneration = taskDiffGeneration;
    setRemoteLoading(true);
    setRemote((current) => current?.error !== undefined ? undefined : current);
    const query = new URLSearchParams({ source });
    if (source === "branch" && branch) query.set("ref", branch);
    if (source !== "task" && projectRoot) query.set("project", projectRoot);
    void api<DiffSourceResult>(roomPath(room.id) + "/diffs?" + query, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setRemote({ source, ref: branch, taskStamp: requestStamp, taskDiffGeneration: requestGeneration, project: projectRoot, value });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setRemote({ source, ref: branch, taskStamp: requestStamp, taskDiffGeneration: requestGeneration, project: projectRoot, error: errorText(error) });
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setRemoteLoading(false);
      });
    return () => controller.abort();
  }, [room.id, tab, source, branch, hasTask, requestTaskStamp, remoteAttempt, projectRoot]);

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
      <div className="mh-work-top" hidden={tab !== "progress" && !room.liveTurns.length && !room.queue?.length && !organization?.decision}>{workTop}</div>
      {tabs.map(({ id: value }) => <div key={value} hidden={tab !== value} role="tabpanel"
        className="mh-inspector-content" data-panel={value} id={`${id}-panel-${value}`} aria-labelledby={`${id}-tab-${value}`}>
        {value === "progress" && notices}
        {tab === "records" && value === "records" && <div className="mh-work-records">{workRecords}</div>}
        {tab === "progress" && value === "progress" && <>
          <RoomProgress room={room} plan={plan} onEndTask={onEndTask} roles={roles} busy={busy} onModel={onModel} onSend={onSend} onResume={onResume}
            onRecords={() => setView("records")}
            timeline={timeline} milestones={milestones} onTimeline={show => setTimelineTask(show ? task.taskSourceEventId : undefined)}
            onLocateEvent={onLocateEvent} onDiff={() => setView(folder ? "files" : "diff")} onDelivery={folder ? undefined : onDelivery}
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
          actions={<PersistentDiffReview archived={archived} review={persistentReview} version={version} files={files} taskBranch={task.taskBranch}
            busy={busy || room.status !== "idle" || task.finalCommitSha !== version?.head ||
              !!room.hasActiveJob || !!room.queue?.length || remoteLoading} onLocateEvent={onLocateEvent} />}
          review={source === "task" && !archived ? persistentReview.draft : undefined} sourcePicker={<DiffSourcePicker source={source} onSourceChange={setSource} hasTask={hasTask}
            projects={projects} projectRoot={projectRoot} onProjectChange={changeProject}
            branches={branches} branch={branch} onBranchChange={setBranch} branchesError={branchesError}
            loading={remoteLoading && !activeDiff} onRefresh={() => setRemoteAttempt((attempt) => attempt + 1)} />}>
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
