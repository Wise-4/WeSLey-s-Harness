import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftRight, GripVertical, Type } from "lucide-react";
import { AlertTriangle, ArrowLeft, Check, ChevronRight, ChevronsDownUp, ChevronsUpDown, CircleAlert, Command, Ellipsis, FolderGit2, FolderOpen, GitBranch, GitMerge, Menu, MessageSquare, Network, PanelLeftOpen, PanelRight, Play, RefreshCw, RotateCcw, Search, Square, Terminal, X } from "lucide-react";
import { isRoomActivity, type DecisionInput, type DeleteResult, type GitSnapshot, type OperatorStateChange, type PreviousProcessAcknowledgement, type RoleProfile,
  type DeliveryPreview, type DeliveryResult, type RoomActivityUpdate, type RoomResumeInput, type RoomStatus, type StopTurnResult, type TeamConfig, type WorkspaceSettingsUpdate, type WsEnvelope } from "@myharness/shared";
import type { SearchSelection } from "./RoomSearch.js";
import { api, ApiError, errorText, roomPath, workspacePath, workspaceRooms } from "./api.js";
import type { ChatDisplay, CollapseAllSignal } from "./timeline-types.js";
import type { ComposerHandle } from "./Composer.js";
import type { StageRequest } from "./Inspector.js";
import type { DialogRequest } from "./dialog-types.js";
import { readOperatorProfile, readPreference, readPreferenceObject, readSidebarCollapsed,
  saveOperatorProfile, savePreference, saveSidebarCollapsed, type OperatorProfile } from "./preferences.js";
import { RoomNotificationButtons, RoomNotificationToast, useRoomNotifications } from "./RoomNotifications.js";
import { forgetRoomDraft } from "./room-drafts.js";
import { Sidebar } from "./Sidebar.js";
import { applyTheme, readTheme, type Theme } from "./themes.js";
import { roomHeadline, statusLabels, type MemorySource, type MessageDraft, type OverrideInput, type RoleInput, type RolePreset,
  type RoomDetail, type RoomEvent, type RoomSummary, type Workspace } from "./types.js";
import { useRoom } from "./use-room.js";
import { useProposal } from "./use-proposal.js";
import { useOperatorState } from "./use-operator-state.js";

const chatDisplayKey = "myharness.v8.chat-display";
const chatDisplays: ReadonlyArray<{ id: ChatDisplay; label: string; title: string }> = [
  { id: "briefing", label: "简报", title: "只显示结论与交付摘要" },
  { id: "timeline", label: "时间线", title: "在工作面板按发生顺序查看执行记录" },
  { id: "full", label: "完整", title: "展开回复全文，在工作面板查看执行细节" },
];
function readChatDisplay(): ChatDisplay {
  const value = readPreference(chatDisplayKey);
  return value === "timeline" || value === "full" ? value : "briefing";
}

const selectionKey = "myharness.selection";
const Dialogs = lazy(() => import("./Dialogs.js").then(({ Dialogs }) => ({ default: Dialogs })));
const MemorySearch = lazy(() => import("./Memory.js").then(({ MemorySearch }) => ({ default: MemorySearch })));
const ProfileDialog = lazy(() => import("./Profile.js").then(({ ProfileDialog }) => ({ default: ProfileDialog })));
const OperatorInstructionsEditor = lazy(() => import("./OperatorInstructions.js").then(({ OperatorInstructionsEditor }) => ({ default: OperatorInstructionsEditor })));
const ChatTimeline = lazy(() => import("./ChatTimeline.js").then(({ ChatTimeline }) => ({ default: ChatTimeline })));
const Composer = lazy(() => import("./Composer.js").then(({ Composer }) => ({ default: Composer })));
const Inspector = lazy(() => import("./Inspector.js").then(({ Inspector }) => ({ default: Inspector })));
const CommandPalette = lazy(() => import("./CommandPalette.js"));
const TerminalDrawer = lazy(() => import("./TerminalDrawer.js"));
interface Selection { workspaceId?: string; roomId?: string; archived?: boolean; searchResult?: boolean }
type ObservedActivity = RoomActivityUpdate & { received: number };

function mergeRoomActivity(room: RoomSummary, activity: ObservedActivity | undefined, after = 0): RoomSummary {
  if (!activity) return room;
  // Finishing a direct turn can change the foreground without touching the stored room timestamp.
  const fresh = activity.received > after;
  return { ...room, ...(fresh && { displayState: activity.displayState }),
    ...(fresh && activity.updatedAt >= room.updatedAt && { title: activity.title, status: activity.status, updatedAt: activity.updatedAt,
    ...(activity.archivedAt !== undefined && { archivedAt: activity.archivedAt }),
    taskState: { ...room.taskState, inboxGroup: activity.inboxGroup } }),
    lastActivityId: Math.max(room.lastActivityId ?? 0, activity.lastActivityId ?? 0) };
}

function HeaderMenu({ onTeam, onPalette, notifications }: {
  onTeam(): void; onPalette(): void; notifications: ReturnType<typeof useRoomNotifications>;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrap.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return <div className="harness-header-menu-wrap" ref={wrap}>
    <button type="button" className="icon-button" aria-label="更多房间操作" aria-haspopup="menu" aria-expanded={open}
      title="更多房间操作" onClick={() => setOpen(!open)}><Ellipsis size={18} aria-hidden="true" /></button>
    {open && <div className="harness-header-menu" role="menu">
      <button type="button" role="menuitem" onClick={() => { setOpen(false); onTeam(); }}>
        <Network size={15} aria-hidden="true" />团队配置
      </button>
      <button type="button" role="menuitem" onClick={() => { setOpen(false); onPalette(); }}>
        <Command size={15} aria-hidden="true" />命令面板
      </button>
      <RoomNotificationButtons menu controls={notifications} />
    </div>}
  </div>;
}

function savedSelection(): Selection {
  const query = new URLSearchParams(window.location.search);
  const workspaceId = query.get("workspace") ?? undefined;
  const roomId = query.get("room") ?? undefined;
  if (workspaceId || roomId) return { workspaceId, roomId, archived: query.get("archive") === "1" };
  const saved = readPreferenceObject(selectionKey);
  return {
    workspaceId: typeof saved.workspaceId === "string" ? saved.workspaceId : undefined,
    roomId: typeof saved.roomId === "string" ? saved.roomId : undefined,
    archived: saved.archived === true,
  };
}

function storeSelection(selection: Selection) {
  const url = new URL(window.location.href);
  if (url.pathname !== "/") {
    url.pathname = "/";
    url.hash = "";
  }
  if (selection.workspaceId) url.searchParams.set("workspace", selection.workspaceId);
  else url.searchParams.delete("workspace");
  if (selection.roomId) url.searchParams.set("room", selection.roomId);
  else url.searchParams.delete("room");
  if (selection.archived) url.searchParams.set("archive", "1");
  else url.searchParams.delete("archive");
  window.history.replaceState(null, "", url);
  savePreference(selectionKey, selection);
}

function Notices({ room, roles, busy, onResume, onEndTask, onAsk, onTeam, onModel, onDismiss, onRecheck, onDetach }: {
  room: RoomDetail; roles: RoleProfile[]; busy: boolean; onResume(input?: RoomResumeInput): void; onEndTask(): void; onAsk(): void; onTeam(): void; onModel(roleId: string): void; onDismiss(): void; onRecheck(): void;
  onDetach(acknowledgement: PreviousProcessAcknowledgement): void;
}) {
  const { taskState, status } = room;
  const recoveryId = taskState.processCheck?.recoveryId;
  const pids = taskState.ownedProcessIds;
  const taskPaused = status === "paused" || status === "interrupted_on_restart" || status === "awaiting_approval";
  const resumeTarget = room.resumeTarget;
  const direct = resumeTarget?.kind === "conversation" && !room.hasActiveJob && !taskState.processCheck && status !== "stopping" && !room.archivedAt
    ? resumeTarget : undefined;
  if (taskState.organization?.decision && !taskState.processCheck && !direct) return null;
  if (taskPaused || status === "needs_check" || direct) {
    const quotaRole = status === "awaiting_approval" ? taskState.organization?.nodes.findLast(({ status }) => status === "failed")?.roleId : undefined;
    const restart = status === "interrupted_on_restart" ? room.events.findLast(({ kind }) => kind === "restart_detected")?.payload as {
      previousStatus?: RoomStatus; diff?: { files?: string[] }; testCommand?: string; testExitCode?: number;
    } | undefined : undefined;
    const canResume = taskPaused && !room.archivedAt && !taskState.processCheck && !taskState.organization?.decision &&
      taskState.organization && taskState.organization.phase !== "done";
    const directHandle = direct && roles.find(role => role.id === direct.roleId)?.handle;
    const owner = room.organizationResumeRoleId ?? (resumeTarget?.kind === "organization" ? resumeTarget.roleId : undefined);
    const ownerHandle = owner && roles.find(role => role.id === owner)?.handle;
    const partner = canResume && !direct && !room.hasActiveJob && room.conversationRoleId
      ? roles.find(role => role.id === room.conversationRoleId)?.handle : undefined;
    const taskTitle = status === "awaiting_approval" ? "任务等待处理" : statusLabels[status];
    const separateTitle = status === "awaiting_approval" ? "主任务等待处理" : "主任务已暂停";
    const mainLabel = ownerHandle ? `恢复 @${ownerHandle} 的主任务` : "恢复主任务";
    const reason = taskState.pauseReason === "Stopped by operator" ? "你已停止任务。"
      : taskState.pauseReason === "Turn stopped by operator" ? "你已停止上一回合。" : taskState.pauseReason?.split("\nACP stderr:")[0];
    const restartDetails = restart && <dl className="restart-summary">
      {restart.previousStatus && <div><dt>中断前阶段</dt><dd>{statusLabels[restart.previousStatus]}</dd></div>}
      {restart.diff?.files && <div><dt>已改文件</dt><dd>{restart.diff.files.length}</dd></div>}
      {restart.testCommand && <div><dt>测试</dt><dd>{restart.testExitCode === undefined ? "暂无结果" : `退出 ${restart.testExitCode}`}</dd></div>}
    </dl>;
    const continueDialogue = direct && <button type="button" className="button secondary" disabled={busy}
      onClick={() => onResume({ target: "conversation", requestEventId: direct.requestEventId })}><Play size={15} />
      {direct.reconcile ? `核对 ${directHandle ? "@" + directHandle + " 的" : ""}中断现场` : directHandle ? `继续与 @${directHandle} 对话` : "继续上次直聊"}</button>;
    const resumeMain = canResume && !room.hasActiveJob && <button type="button" className="button secondary" disabled={busy}
      onClick={() => onResume({ target: "organization" })}><Play size={15} />{mainLabel}</button>;
    const askAgain = partner && <button type="button" className="button secondary" disabled={busy} onClick={onAsk}>接着问 @{partner}</button>;
    const switchModel = quotaRole && <button type="button" className="button secondary" onClick={() => onModel(quotaRole)}>本聊天切模</button>;
    if (room.displayState) {
      if (!continueDialogue && !canResume) return null;
      return <section className="room-task-context" aria-label="对话与主任务">
        {continueDialogue}{askAgain}
        {canResume && <details>
          <summary>后台主任务{ownerHandle && ` · @${ownerHandle}`}</summary>
          <div><span>{separateTitle}{reason && `：${reason}`}</span>{restartDetails}{switchModel}{resumeMain}
            {taskState.taskSourceEventId && <button type="button" className="button secondary" disabled={busy}
              onClick={onEndTask}>结束后台任务</button>}</div>
        </details>}
      </section>;
    }
    return <section className="room-notices" aria-label="任务状态"><div className="notice">
      <AlertTriangle size={16} aria-hidden="true" /><div className="notice-content">
        <strong>{direct ? "上次直聊未完成" : partner && ownerHandle ? `@${ownerHandle} 的${separateTitle}` : taskTitle}</strong>
        {partner && <p>当前与 @{partner} 对话，直接输入即可。</p>}
        {(taskPaused || taskState.processCheck) && reason && <p>{direct ? "主任务：" : ""}{reason}</p>}
        {restartDetails}
      </div>
      {switchModel}{askAgain}{continueDialogue}{resumeMain}
      {taskState.processCheck && <button type="button" className="button secondary"
        disabled={busy || room.hasActiveJob} onClick={onRecheck}><RotateCcw size={14} aria-hidden="true" />重新核对进程</button>}
      {recoveryId && pids?.length ? <button type="button" className="button secondary"
        disabled={busy || room.hasActiveJob} onClick={() => onDetach({ recoveryId, pids })}>人工核对并解绑…</button> : null}
      {!direct && !room.hasActiveJob && !taskState.processCheck && (!canResume || taskState.pauseReason) && <button type="button" className="icon-button notice-dismiss" aria-label="忽略提示" title="忽略提示"
        disabled={busy} onClick={onDismiss}><X size={14} aria-hidden="true" /></button>}
    </div></section>;
  }
  if (!taskState.team) return <section className="room-notices" aria-label="团队配置">
    <div className="notice"><Network size={18} aria-hidden="true" />
      <div className="notice-content"><strong>为房间指定主脑与执行池</strong></div>
      <button type="button" className="button secondary" onClick={onTeam}>配置团队</button>
    </div>
  </section>;
  return null;
}

const dockKey = "myharness.conversation.side";

function ConversationDock({ right, move }: { right: boolean; move(): void }) {
  const gesture = useRef<{ start: number; moved: boolean; over: boolean } | null>(null);
  const [hint, setHint] = useState<"dragging" | "over">();
  const title = right ? "将对话移回中间" : "将对话移到右侧";
  return <button className="mh-chat-dock" type="button" aria-label={title} title={title+" · 可拖动或点击"}
    data-drag={hint} onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0) return;
      gesture.current = { start: event.clientX, moved: false, over: false };
      event.currentTarget.setPointerCapture(event.pointerId);
    }} onPointerMove={event => {
      const drag = gesture.current;
      if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId) || !drag.moved && Math.abs(event.clientX - drag.start) < 6) return;
      drag.moved = true;
      const stage = event.currentTarget.closest(".workspace-shell")!.querySelector(".mh-inspector");
      const bounds = stage?.getBoundingClientRect();
      drag.over = bounds ? event.clientX >= bounds.left && event.clientX <= bounds.right && event.clientY >= bounds.top &&
        event.clientY <= bounds.bottom : event.clientX > window.innerWidth * .7;
      setHint(drag.over ? "over" : "dragging");
    }} onPointerUp={event => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      setHint(undefined);
      if (gesture.current?.over) move();
    }} onLostPointerCapture={() => setHint(undefined)}
    onPointerCancel={() => { gesture.current = null; setHint(undefined); }}
    onKeyDown={event => {
      if (event.key === (right ? "ArrowLeft" : "ArrowRight")) { event.preventDefault(); move(); }
    }} onClick={event => {
      if (!event.detail || !gesture.current?.moved) move();
      gesture.current = null;
    }}>
    <GripVertical size={16} aria-hidden="true" />
    <span>对话</span><ArrowLeftRight size={14} aria-hidden="true" />
  </button>;
}

export function App() {
  const [chatDisplay, setChatDisplay] = useState(readChatDisplay);
  const [selection, setSelection] = useState(savedSelection);
  const [archiveWorkspace, setArchiveWorkspace] = useState(selection.archived ? selection.workspaceId : undefined);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [removedWorkspaces, setRemovedWorkspaces] = useState<Workspace[]>([]);
  const [roles, setRoles] = useState<RoleProfile[]>([]);
  const [presets, setPresets] = useState<RolePreset[]>([]);
  const [roomLists, setRoomLists] = useState<{ workspaceId: string; includesArchive: boolean; rooms: RoomSummary[] }>();
  const workspaceActivity = useRef(new Map<string, ObservedActivity>());
  const receivedActivity = useRef(0);
  const [catalogReady, setCatalogReady] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [roomsError, setRoomsError] = useState("");
  const [roomsAttempt, setRoomsAttempt] = useState(0);
  const roomListRevision = useRef(0);
  const roomListSync = useRef<{ reload(): void; cancel(): void } | undefined>(undefined);
  const operatorState = useOperatorState();
  const { readActivity, markRead, refresh: refreshOperatorState, applyChange: applyOperatorStateChange } = operatorState;
  const [dialog, setDialog] = useState<DialogRequest>();
  // 收窄时保留显式打开的工作面板。操作抽屉不改变桌面的开合状态。
  const [desktopPanel, setDesktopPanel] = useState<boolean>();
  const [drawer, setDrawer] = useState<boolean>();
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1051px)").matches);
  const inspector = wide ? desktopPanel ?? true : drawer ?? desktopPanel ?? false;
  const setInspector = wide ? setDesktopPanel : setDrawer;
  const [docked, setDocked] = useState(() => readPreference(dockKey) === "right");
  const chatRight = docked && wide && inspector;
  const [workTop, setWorkTop] = useState<HTMLDivElement | null>(null);
  const [workRecords, setWorkRecords] = useState<HTMLDivElement | null>(null);
  function moveConversation() {
    setDesktopPanel(undefined);
    setDrawer(undefined);
    setDocked(!chatRight);
    savePreference(dockKey, chatRight ? "center" : "right");
  }
  const [diffVisible, setDiffVisible] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarCollapsed);
  const [collapseAll, setCollapseAll] = useState<CollapseAllSignal>({ collapsed: false, version: 0 });
  const [profile, setProfile] = useState<OperatorProfile>(readOperatorProfile);
  const [profileOpen, setProfileOpen] = useState(false);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const toggleTerminal = useCallback(() => {
    setNav(false);
    setInspector(true);
    setTerminalOpen(current => !current);
  }, [setInspector]);
  useEffect(() => { if (!inspector) setTerminalOpen(false); }, [inspector]);
  const [stageRequest, setStageRequest] = useState<StageRequest>();
  const [nav, setNav] = useState(false);
  const [busyRooms, setBusyRooms] = useState<ReadonlySet<string>>(() => new Set());
  const pendingRoomActions = useRef(new Set<string>());
  const composer = useRef<ComposerHandle>(null);
  const stoppingById = useRef(new Set<string>());
  const [stoppingTurns, setStoppingTurns] = useState<ReadonlySet<string>>(() => new Set());
  const [alert, setAlert] = useState<{ text: string; tone: "error" | "success"; roomId?: string; action?: { label: string; run(): void } }>();
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [historyTarget, setHistoryTarget] = useState<{ roomId: string; id: number; opening?: RoomDetail }>();
  const [focusedSource, setFocusedSource] = useState<RoomEvent>();
  const [sourceReturn, setSourceReturn] = useState<{ workspaceId: string; roomId: string; archived: boolean; label: string; memory: boolean; records: boolean }>();
  const sourceRequest = useRef<AbortController | undefined>(undefined);
  const workspace = selection.workspaceId ? workspaces.find(({ id }) => id === selection.workspaceId) : workspaces[0];
  const missingWorkspace = catalogReady && !!selection.workspaceId && !workspace;
  const workspaceId = workspace?.id;
  const archivesOpen = !!workspaceId && archiveWorkspace === workspaceId;
  const roomList = roomLists?.workspaceId === workspaceId ? roomLists : undefined;
  const rooms = roomList?.rooms ?? [];
  const roomListReady = roomList !== undefined;
  const archivedSelectionLoading = selection.archived && archivesOpen && !roomList?.includesArchive;
  const selectedRoom = rooms.find(({ id, archivedAt }) => id === selection.roomId && (archivesOpen || archivedAt == null)) ??
    (archivedSelectionLoading ? undefined : rooms.find(({ archivedAt }) => archivedAt == null));
  const source = focusedSource?.workspaceId === workspaceId && focusedSource?.roomId === selection.roomId ? focusedSource : undefined;
  const searchRoomId = selection.workspaceId === workspaceId && selection.searchResult ? selection.roomId : undefined;
  const roomId = source?.roomId ?? searchRoomId ?? selectedRoom?.id;
  const { room, connection, error: roomError, refresh, forgetRoom, loadHistory, terminalUpdate } =
    useRoom(roomId, inspector && diffVisible, historyTarget ?? source);
  const plan = useProposal(room?.openingHistory ? undefined : room);
  const documentTitle = room?.title ?? selectedRoom?.title;
  const notifications = useRoomNotifications(roomId, documentTitle ? `${documentTitle} · Straw` : "Straw", readActivity, openRoomNotice);
  const observeRoomActivity = useEffectEvent(notifications.observe);
  const refreshWorkspaceCatalog = useEffectEvent(async () => {
    if (!catalogReady) {
      setCatalogAttempt((value) => value + 1);
      return;
    }
    try {
      setWorkspaces(await api<Workspace[]>("/workspaces"));
    } catch {
      // Keep the current catalog while the daemon is unreachable.
    }
  });
  const onActivityReconnect = useEffectEvent(() => {
    void refreshOperatorState();
    void refreshWorkspaceCatalog();
    setRoomsAttempt((value) => value + 1);
  });
  const onOperatorStateChange = useEffectEvent((change: OperatorStateChange) => {
    applyOperatorStateChange(change);
  });
  const onWorkspaceRoomsChanged = useEffectEvent((workspace: string, room: string, action?: string) => {
    if (action === "deleted" && room) {
      workspaceActivity.current.delete(room);
      setRoomLists((current) => current?.workspaceId === workspace && current.rooms.some(({ id }) => id === room)
        ? { ...current, rooms: current.rooms.filter(({ id }) => id !== room) } : current);
    }
    if (workspace !== workspaceId) return;
    setRoomsAttempt((value) => value + 1);
  });
  const busy = !!room?.openingHistory || !!roomId && busyRooms.has(roomId);
  const visibleRoom = useRef(roomId);

  useLayoutEffect(() => { visibleRoom.current = roomId; }, [roomId]);
  useEffect(() => {
    setCollapseAll(current => current.version === 0 ? current : { collapsed: false, version: 0 });
  }, [roomId]);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 1051px)");
    const update = () => {
      setWide(query.matches);
      if (query.matches) setNav(false);
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  const events = room?.events;
  const latestEvent = useMemo(() => events?.findLast(isRoomActivity)?.id ?? 0, [events]);
  const observedActivity = Math.max(room?.lastActivityId ?? 0, selectedRoom?.id === roomId ? selectedRoom?.lastActivityId ?? 0 : 0, latestEvent);
  useEffect(() => {
    if (!roomId || !observedActivity) return;
    const read = () => {
      if (document.visibilityState === "hidden") return;
      markRead(roomId, observedActivity);
    };
    read();
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, [roomId, observedActivity, markRead]);

  useEffect(() => {
    const controller = new AbortController();
    setCatalogError("");
    void Promise.all([
      api<Workspace[]>("/workspaces", { signal: controller.signal }),
      api<RoleProfile[]>("/roles", { signal: controller.signal }),
    ]).then(([spaces, profiles]) => {
      setWorkspaces(spaces);
      setRoles(profiles);
      setCatalogReady(true);
    }).catch((error: unknown) => { if (!controller.signal.aborted) setCatalogError(errorText(error)); });
    void api<RolePreset[]>("/roles/presets", { signal: controller.signal }).then(setPresets).catch(() => {});
    return () => controller.abort();
  }, [catalogAttempt]);

  useEffect(() => {
    if (!catalogReady) return;
    let retry: number | undefined;
    let socket: WebSocket | undefined;
    let closed = false;
    let opened = false;
    let failed = false;
    function connectActivity() {
      const url = new URL("/ws", window.location.href);
      url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("workspaceActivity", "all");
      const client = new WebSocket(url);
      socket = client;
      const sequences = new Map<string, number>();
      client.onopen = () => {
        if (opened || failed) onActivityReconnect();
        opened = true;
        failed = false;
      };
      client.onmessage = ({ data }) => {
        if (closed || socket !== client || typeof data !== "string") return;
        let envelope: WsEnvelope;
        try {
          envelope = JSON.parse(data) as WsEnvelope;
        } catch { return; }
        if (envelope?.type === "workspace.removed") {
          const removed = (envelope.payload as { workspaceId?: string } | undefined)?.workspaceId;
          if (removed) setWorkspaces((current) => current.filter(({ id }) => id !== removed));
          return;
        }
        if (envelope?.type === "workspace.rooms_changed") {
          const payload = envelope.payload as { workspaceId?: string; roomId?: string; action?: string } | undefined;
          if (payload?.workspaceId) onWorkspaceRoomsChanged(payload.workspaceId, payload.roomId ?? "", payload.action);
          return;
        }
        if (envelope?.type === "operator.state_changed") {
          onOperatorStateChange(envelope.payload as OperatorStateChange);
          return;
        }
        if (envelope?.type !== "workspace.room_activity") return;
        const { roomId, seq } = envelope;
        const payload = envelope.payload as RoomActivityUpdate;
        if (!payload?.workspaceId || seq <= (sequences.get(roomId) ?? 0)) return;
        sequences.set(roomId, seq);
        const previous = workspaceActivity.current.get(roomId);
        const next = { ...payload, received: ++receivedActivity.current, lastActivityId: Math.max(previous?.lastActivityId ?? 0, payload.lastActivityId ?? 0) };
        workspaceActivity.current.set(roomId, next);
        observeRoomActivity(roomId, payload);
        setRoomLists((current) => current?.workspaceId === payload.workspaceId && current.rooms.some(({ id }) => id === roomId) ? {
          ...current, rooms: current.rooms.map((room) => room.id === roomId ? mergeRoomActivity(room, next) : room),
        } : current);
      };
      client.onclose = () => {
        failed = true;
        if (!closed && socket === client) retry = window.setTimeout(connectActivity, 4000);
      };
    }
    connectActivity();
    return () => {
      closed = true;
      window.clearTimeout(retry);
      if (socket?.readyState === WebSocket.CONNECTING) socket.onopen = () => socket?.close();
      else socket?.close();
    };
  }, [catalogReady]);

  useEffect(() => {
    const restore = () => {
      if (document.visibilityState === "hidden") {
        roomListSync.current?.cancel();
        return;
      }
      void refreshWorkspaceCatalog();
      roomListSync.current?.reload();
    };
    document.addEventListener("visibilitychange", restore);
    return () => document.removeEventListener("visibilitychange", restore);
  }, []);

  useEffect(() => {
    setRoomsError("");
    if (!workspaceId) {
      roomListSync.current = undefined;
      return;
    }
    let request: AbortController | undefined;
    let pendingReload = false;
    function load() {
      if (document.visibilityState === "hidden" || request) {
        pendingReload = true;
        return;
      }
      pendingReload = false;
      const controller = new AbortController();
      const revision = roomListRevision.current;
      const activityAtStart = receivedActivity.current;
      request = controller;
      const path = workspaceRooms(workspaceId!) + (archivesOpen ? "?archive=all" : "");
      void api<RoomSummary[]>(path, { signal: controller.signal }).then((values) => {
        if (!controller.signal.aborted && roomListRevision.current === revision) {
          setRoomLists({ workspaceId: workspaceId!, includesArchive: archivesOpen,
            rooms: values.map((room) => mergeRoomActivity(room, workspaceActivity.current.get(room.id), activityAtStart)) });
          setRoomsError("");
        }
      }).catch((error: unknown) => {
        if (!controller.signal.aborted && roomListRevision.current === revision) setRoomsError(errorText(error));
      }).finally(() => {
        if (request === controller) request = undefined;
        if (pendingReload && !controller.signal.aborted) load();
      });
    }
    function reload() {
      pendingReload = true;
      load();
    }
    roomListSync.current = {
      reload,
      cancel() {
        pendingReload = false;
        request?.abort();
        request = undefined;
      },
    };
    reload();
    return () => {
      if (roomListSync.current?.reload === reload) roomListSync.current = undefined;
      request?.abort();
      pendingReload = false;
    };
  }, [workspaceId, archivesOpen, roomsAttempt]);

  const listedRoom = rooms.find(({ id }) => id === roomId);
  const selectedArchived = (room && (!listedRoom || room.updatedAt > listedRoom.updatedAt) ? room : listedRoom)?.archivedAt != null;
  useEffect(() => {
    if (source && selectedArchived) setArchiveWorkspace(source.workspaceId);
  }, [source, selectedArchived]);
  useEffect(() => {
    if (catalogReady && !missingWorkspace && !archivedSelectionLoading && (!workspaceId || roomListReady)) {
      storeSelection({ workspaceId, roomId, archived: selectedArchived });
      if (workspaceId && roomId && !selectedArchived) savePreference("myharness.last-room." + workspaceId, roomId);
    }
  }, [catalogReady, missingWorkspace, workspaceId, roomId, roomListReady, archivedSelectionLoading, selectedArchived]);

  useEffect(() => {
    setAlert((current) => current?.roomId === roomId ? current : undefined);
  }, [roomId]);

  useEffect(() => {
    if (!alert) return;
    const timer = window.setTimeout(() => setAlert(undefined), alert.action ? 12000 : alert.tone === "error" ? 8000 : 4500);
    return () => window.clearTimeout(timer);
  }, [alert]);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed(!sidebarCollapsed);
    saveSidebarCollapsed(!sidebarCollapsed);
  }, [sidebarCollapsed]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (mod && !event.altKey && key === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if (mod && !event.altKey && (key === "\\" || event.code === "Backslash" || key === "b")) {
        event.preventDefault();
        toggleSidebar();
        return;
      }
      if (mod && !event.altKey && key === "j") {
        if (!roomId) return;
        event.preventDefault();
        toggleTerminal();
        return;
      }
      if (mod && !event.altKey && (key === "i" || event.key === ".")) {
        if (!roomId) return;
        event.preventDefault();
        setInspector(!inspector);
        return;
      }
      if (event.key === "Escape") {
        if (paletteOpen) { setPaletteOpen(false); return; }
        if (nav) { setNav(false); return; }
        if (document.querySelector("dialog[open]")) return;
        if (inspector) setInspector(false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [roomId, paletteOpen, nav, inspector, setInspector, toggleSidebar, toggleTerminal]);

  useEffect(() => () => sourceRequest.current?.abort(), []);

  function selectRoom(selection: Selection) {
    sourceRequest.current?.abort();
    setSourceReturn(undefined);
    setFocusedSource(undefined);
    setHistoryTarget(undefined);
    setSelection(selection);
  }

  function openRoomNotice({ workspaceId: targetWorkspace, roomId: targetRoom }: { workspaceId: string; roomId: string }) {
    if (!workspaces.some(({ id }) => id === targetWorkspace)) setCatalogAttempt((value) => value + 1);
    if (workspaceId === targetWorkspace && !rooms.some(({ id }) => id === targetRoom)) setRoomsAttempt((value) => value + 1);
    selectRoom({ workspaceId: targetWorkspace, roomId: targetRoom });
    setNav(false);
  }

  function openRoomSearchResult(hit: SearchSelection) {
    if (hit.archivedAt != null) setArchiveWorkspace(workspaceId);
    selectRoom({ workspaceId, roomId: hit.roomId, searchResult: true, archived: hit.archivedAt != null });
    if (hit.eventId !== null) setHistoryTarget({ roomId: hit.roomId, id: hit.eventId, opening: hit.opening });
    setNav(false);
    if (!wide) setInspector(false);
  }

  function toggleArchives() {
    if (archivesOpen && selectedArchived) selectRoom({ workspaceId });
    setArchiveWorkspace(archivesOpen ? undefined : workspaceId);
  }

  const openMemorySource = useCallback(async (hit: MemorySource, callerSignal?: AbortSignal, memory = false): Promise<void> => {
    const id = hit.sourceEventId;
    if (!workspaceId || id === undefined) throw new Error("这条记忆尚无可定位的原话。");
    const target = hit.workspaceId ?? workspaceId;
    if (target !== workspaceId && !hit.roomId) throw new Error("这条跨工作区引用缺少来源房间。");
    sourceRequest.current?.abort();
    const controller = new AbortController();
    sourceRequest.current = controller;
    const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
    try {
      const event = await api<RoomEvent>(`${workspacePath(target)}/events/${id}`, { signal });
      if (signal.aborted) return;
      if (event.id !== id || event.workspaceId !== target || (hit.roomId && event.roomId !== hit.roomId)) {
        throw new Error("原话与该记忆的房间信息不一致。");
      }
      if (!workspaces.some(item => item.id === target)) {
        const latest = await api<Workspace[]>("/workspaces", { signal });
        if (signal.aborted) return;
        if (!latest.some(item => item.id === target)) throw new Error("来源工作区已不存在。");
        setWorkspaces(latest);
      }
      if (roomId && roomId !== event.roomId) setSourceReturn(previous => previous ?? {
        workspaceId, roomId, archived: selectedArchived, memory, records: !!workRecords,
        label: [workspace?.name, documentTitle].filter(Boolean).join(" / "),
      });
      setMemoryOpen(false);
      setHistoryTarget(undefined);
      setFocusedSource(event);
      if (target !== workspaceId) setArchiveWorkspace(target);
      setSelection({ workspaceId: target, roomId: event.roomId });
      if (target === workspaceId && !rooms.some(({ id }) => id === event.roomId)) setRoomsAttempt((value) => value + 1);
      setNav(false);
      if (!wide) setInspector(false);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 404) throw new Error("来源工作区中找不到这条原话。");
      throw error;
    } finally {
      if (sourceRequest.current === controller) sourceRequest.current = undefined;
    }
  }, [workspaceId, workspace?.name, roomId, selectedArchived, documentTitle, workspaces, rooms, wide, workRecords]);

  const openMemoryBadge = useCallback((hit: MemorySource, memory = false) => {
    setAlert(undefined);
    void openMemorySource(hit, undefined, memory).catch((error: unknown) => setAlert({ tone: "error", text: errorText(error) }));
  }, [openMemorySource]);

  function returnFromSource() {
    if (!sourceReturn) return;
    const { workspaceId, roomId, archived, memory, records } = sourceReturn;
    if (archived) setArchiveWorkspace(workspaceId);
    selectRoom({ workspaceId, roomId, archived, searchResult: true });
    if (memory || records) {
      setStageRequest({ roomId, memory, records: !memory && records });
      setInspector(true);
    }
  }

  function beginRoomAction(id: string) {
    if (pendingRoomActions.current.has(id)) return false;
    pendingRoomActions.current.add(id);
    setBusyRooms(new Set(pendingRoomActions.current));
    return true;
  }

  function endRoomAction(id: string) {
    pendingRoomActions.current.delete(id);
    setBusyRooms(new Set(pendingRoomActions.current));
  }

  const roomAction = useCallback(async (path: string, body: unknown, success?: string, method?: "DELETE") => {
    if (!roomId || !beginRoomAction(roomId)) throw new Error("房间操作暂不可用");
    if (visibleRoom.current === roomId) setAlert(undefined);
    try {
      await api(roomPath(roomId) + path, { body, method });
      if (visibleRoom.current === roomId) {
        if (success) setAlert({ tone: "success", text: success });
        // The connected room has already received the accepted event and state over WS.
        // Refetching the whole history here would buffer incoming chunks behind another GET.
        if (path !== "/messages" || connection !== "online") refresh();
      }
    } catch (error) {
      const message = path === "/revert-turn" && error instanceof ApiError && error.status === 409
        ? "回退冲突：停止后工作树或暂存区发生变更，已保留现场。"
        : errorText(error);
      if (visibleRoom.current === roomId && path !== "/messages") {
        setAlert({ tone: "error", text: message });
        if ((path === "/decision" || path === "/resume") && error instanceof ApiError && error.status === 409) refresh();
      }
      throw error;
    } finally {
      endRoomAction(roomId);
    }
  }, [roomId, refresh, connection]);

  async function registerWorkspace(input: { name: string; projectRoots: string[]; primaryProjectRoot: string }) {
    try {
      const created = await api<Workspace>("/workspaces", { body: input });
      setWorkspaces((current) => current.some(({ id }) => id === created.id) ? current : [...current, created]);
      selectRoom({ workspaceId: created.id });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409 || input.projectRoots.length !== 1) throw error;
      const refreshed = await api<Workspace[]>("/workspaces");
      setWorkspaces(refreshed);
      const existing = refreshed.find(({ projects }) => projects?.length === 1 && projects[0]!.repoRoot === input.projectRoots[0]);
      if (!existing) throw error;
      selectRoom({ workspaceId: existing.id });
    }
  }

  async function createRoom(title: string, projectRoot?: string) {
    if (!workspaceId) return;
    const created = await api<RoomSummary>(workspaceRooms(workspaceId), { body: { title, projectRoot } });
    setRoomLists((current) => ({
      workspaceId, includesArchive: current?.workspaceId === workspaceId && current.includesArchive,
      rooms: [created, ...(current?.workspaceId === workspaceId ? current.rooms.filter(({ id }) => id !== created.id) : [])],
    }));
    setRoomsAttempt((value) => value + 1);
    selectRoom({ workspaceId, roomId: created.id });
    setNav(false);
  }

  async function saveRole(input: RoleInput, id?: string) {
    const stored = await api<RoleProfile>(id ? "/roles/" + encodeURIComponent(id) : "/roles", { method: id ? "PUT" : "POST", body: input });
    setRoles((current) => id ? current.map((role) => role.id === id ? stored : role) : [...current, stored]);
  }

  async function renameRoom(id: string, title: string) {
    const renamed = await api<RoomSummary>(roomPath(id), { method: "PATCH", body: { title } });
    setRoomLists((current) => current && ({ ...current, rooms: current.rooms.map((item) => item.id === id ? renamed : item) }));
    if (visibleRoom.current === id) refresh();
    setRoomsAttempt((value) => value + 1);
  }

  async function archiveRoom(item: RoomSummary, archiving = item.archivedAt == null) {
    if (!beginRoomAction(item.id)) return;
    try {
      const updated = await api<RoomSummary>(roomPath(item.id) + (archiving ? "/archive" : "/restore"), { method: "POST" });
      roomListRevision.current++;
      setRoomLists((current) => current?.workspaceId === item.workspaceId ? {
        ...current, rooms: current.rooms.map((room) => room.id === item.id ? { ...room, ...updated } : room),
      } : current);
      if (visibleRoom.current === item.id) {
        if (archiving && !archivesOpen) selectRoom({ workspaceId: item.workspaceId });
        else refresh();
      }
      setRoomsAttempt((value) => value + 1);
    } catch (error) {
      setAlert({ tone: "error", text: errorText(error), roomId: visibleRoom.current });
    } finally {
      endRoomAction(item.id);
    }
  }

  async function saveTeam(id: string, team: TeamConfig) {
    await api<RoomSummary>(roomPath(id), { method: "PATCH", body: { team } });
    if (visibleRoom.current === id) refresh();
  }

  async function saveWorkspaceSettings(id: string, input: WorkspaceSettingsUpdate & {
    name?: string; projectRoots?: string[]; primaryProjectRoot?: string;
  }) {
    const updated = await api<Workspace>(workspacePath(id), { method: "PATCH", body: input });
    setWorkspaces((values) => values.map((item) => item.id === id ? updated : item));
  }

  async function removeWorkspace(target: Workspace) {
    await api(workspacePath(target.id), { method: "DELETE" });
    const remaining = workspaces.filter(({ id }) => id !== target.id);
    setWorkspaces(remaining);
    setRemovedWorkspaces((current) => [...current.filter(({ id }) => id !== target.id), { ...target, deletedAt: Date.now() }]);
    if (workspaceId === target.id) selectRoom({ workspaceId: remaining[0]?.id });
    setRoomsAttempt((value) => value + 1);
  }

  async function loadRemovedWorkspaces() {
    const all = await api<Workspace[]>("/workspaces?includeDeleted=1");
    setRemovedWorkspaces(all.filter(({ deletedAt }) => deletedAt != null));
  }

  async function restoreWorkspace(id: string) {
    const restored = await api<Workspace>(workspacePath(id) + "/restore", { method: "POST" });
    setRemovedWorkspaces((current) => current.filter((item) => item.id !== id));
    setWorkspaces((current) => current.some((item) => item.id === id) ? current : [...current, restored]);
    selectRoom({ workspaceId: restored.id });
  }

  async function openDirectory(id: string, worktreeId?: string) {
    await api(workspacePath(id) + "/open", { body: { worktreeId } });
  }

  async function confirmDelivery(id: string, preview: DeliveryPreview) {
    const result = await api<DeliveryResult>(roomPath(id) + "/delivery/merge", {
      body: { expectedDefaultHead: preview.defaultHead, expectedTaskHead: preview.taskHead, expectedTargetVersion:preview.targetVersion },
    });
    if (visibleRoom.current === id) refresh();
    setAlert({ tone: "success", text: `已合入 ${result.defaultBranch} · ${result.commitSha.slice(0, 12)}`,
      action: { label: "开始新任务", run: () => { void resetTask(id); } } });
  }

  function openEndTask() {
    if (!room) return;
    const {taskSourceEventId, mandateEpoch:expectedEpoch, organization} = room.taskState;
    if (organization && organization.phase !== "done" && taskSourceEventId) {
      setDialog({kind:"endTask", room, input:{expectedEpoch,taskSourceEventId}});
    } else if (plan.eventId) {
      setDialog({kind:"endTask", room, input:{expectedEpoch,proposalEventId:plan.eventId}});
    }
  }

  async function endTask(id: string, input: import("@myharness/shared").EndTaskInput) {
    if (roomId !== id) throw new Error("会话已切换，请回到原会话核对。");
    await roomAction("/task/end", input, input.proposalEventId ? "方案已撤回，原文保留。" : "主任务已结束，聊天和改动已保留。");
    setRoomsAttempt(value=>value+1);
  }

  async function resetTask(id: string) {
    if (!beginRoomAction(id)) return;
    setAlert(undefined);
    try {
      await api(roomPath(id) + "/task/reset", { method: "POST" });
      if (visibleRoom.current === id) {
        setAlert({ tone: "success", text: "已解绑当前任务，可以开始新任务。" });
        refresh();
      }
      setRoomsAttempt((value) => value + 1);
    } catch (error) {
      if (visibleRoom.current === id) setAlert({ tone: "error", text: errorText(error) });
    } finally {
      endRoomAction(id);
    }
  }

  async function deleteRoom(id: string) {
    await api<DeleteResult>(roomPath(id), { method: "DELETE" });
    roomListRevision.current++;
    forgetRoom(id);
    forgetRoomDraft(id);
    notifications.clear(id);
    workspaceActivity.current.delete(id);
    setRoomLists((current) => current && ({ ...current, rooms: current.rooms.filter((item) => item.id !== id) }));
    if (visibleRoom.current === id) selectRoom({ workspaceId });
    setRoomsAttempt((value) => value + 1);
  }

  async function deleteRole(id: string) {
    await api<DeleteResult>("/roles/" + encodeURIComponent(id), { method: "DELETE" });
    setRoles((current) => current.filter((role) => role.id !== id));
  }

  const stopTurn = useCallback(async (turnId: string) => {
    if (!roomId || stoppingById.current.has(turnId)) return;
    stoppingById.current.add(turnId);
    setStoppingTurns(new Set(stoppingById.current));
    try {
      await api<StopTurnResult>(roomPath(roomId) + "/turns/" + encodeURIComponent(turnId) + "/stop", { method: "POST" });
    } catch (error) {
      if (visibleRoom.current === roomId && !(error instanceof ApiError && error.status === 404)) {
        setAlert({ tone: "error", text: errorText(error) });
      }
    } finally {
      stoppingById.current.delete(turnId);
      setStoppingTurns(new Set(stoppingById.current));
      if (visibleRoom.current === roomId) refresh();
    }
  }, [roomId, refresh]);

  async function overrideRole(roleId: string, input: OverrideInput, resumeEpoch?: number) {
    await roomAction("/roles/" + encodeURIComponent(roleId) + "/override", input, "已更新当前聊天的模型设置。");
    if (resumeEpoch !== undefined) await roomAction("/resume", {target:"organization",expectedEpoch:resumeEpoch});
  }

  async function resetRoleSession(roleId: string) {
    await roomAction("/roles/" + encodeURIComponent(roleId) + "/reset-session", {}, "已重置当前房间的角色会话。");
  }

  const openRoleModel = (roleId: string) => setDialog({ kind: "override", roleId });
  const openTeam = () => setDialog({ kind: "team", room: room ?? selectedRoom });
  const toggleCollapseAll = () => setCollapseAll((current) => ({ collapsed: !current.collapsed, version: current.version + 1 }));
  const changeTheme = (value: Theme) => { applyTheme(value); setTheme(value); };
  const openStage = useCallback((request: Omit<StageRequest, "roomId"> = {}) => {
    if (!roomId) return;
    setNav(false);
    setInspector(true);
    setStageRequest({ roomId, ...request });
  }, [roomId, setInspector]);
  const openTimelineStage = useCallback((nodeId?: string) => openStage({ nodeId }), [openStage]);
  const openPlan = useCallback(() => openStage({ progress: true }), [openStage]);
  const openRecords = useCallback(() => openStage({ records: true }), [openStage]);
  function changeChatDisplay(value: ChatDisplay) {
    setChatDisplay(value);
    savePreference(chatDisplayKey, value);
    if (value !== "briefing") openRecords();
    else if (inspector) openPlan();
  }
  const openTaskDiff = useCallback(() => openStage({ source: "task" }), [openStage]);
  const quoteReply = useCallback<ComposerHandle["quoteReply"]>((quote, explainWith) => {
    composer.current?.quoteReply(quote, explainWith);
  }, []);
  async function send(draft: MessageDraft) {
    try {
      await roomAction("/messages", draft);
    } catch (error) {
      if ((draft.proposal || draft.proposalRef) && visibleRoom.current === roomId && error instanceof ApiError && error.status === 409) {
        setAlert({ tone: "error", text: error.message, roomId });
        refresh();
        plan.reload();
      }
      throw error;
    }
  }
  const cancelQueued = (id?: string) => {
    void roomAction(id === undefined ? "/queue" : "/queue/" + encodeURIComponent(id), undefined, undefined, "DELETE").catch(() => {});
  };
  const resume = (input?: RoomResumeInput) => { void roomAction("/resume", input ?? {}).catch(() => {}); };
  const dismissNotice = () => { void roomAction("/dismiss-notice", {}, "已忽略提示。").catch(() => {}); };
  const stop = () => { void roomAction("/stop", {}).catch(() => {}); };
  const revert = (expected: GitSnapshot) => { void roomAction("/revert-turn", { expected }, "已退回本轮修改前。").catch(() => {}); };
  const decide = useCallback((input: DecisionInput) => roomAction("/decision", input), [roomAction]);
  const headerRoom = room ?? (selectedRoom?.id === roomId ? selectedRoom : undefined);
  const headerProject = workspace?.projects?.find(({ repoRoot }) => repoRoot === (headerRoom?.projectRoot ?? room?.projectRoot ?? workspace.repoRoot));
  const root = headerProject?.repoRoot ?? workspace?.repoRoot;
  const [checkout,setCheckout] = useState<{root:string;branch:string}>();
  useEffect(()=>{
    if (!workspaceId || !root) return;
    const controller = new AbortController();
    const refreshBranch = () => {
      void api<{current?:string}>(workspacePath(workspaceId) + "/branches?" + new URLSearchParams({project:root}),
        {signal:controller.signal}).then(info=>{
          if (!controller.signal.aborted) setCheckout({root,branch:info.current ?? "HEAD"});
        }).catch(()=>{ if (!controller.signal.aborted) setCheckout(undefined); });
    };
    refreshBranch();
    window.addEventListener("focus",refreshBranch);
    return ()=>{controller.abort();window.removeEventListener("focus",refreshBranch)};
  },[workspaceId,root]);
  const running = room?.hasActiveJob || headerRoom?.status === "stopping";
  const headline = headerRoom && roomHeadline(headerRoom, roles);
  const sidebarRooms = room && !rooms.some(({ id }) => id === room.id)
    ? [room, ...rooms] : rooms.map((listed) => room?.id === listed.id && room.updatedAt >= listed.updatedAt ? room : listed);
  const activeSidebarRooms = sidebarRooms.filter(({ archivedAt }) => archivedAt == null);
  const loadError = catalogError || roomsError || roomError;
  const connecting = roomId ? connection : catalogReady ? "online" : "connecting";
  const connectionText = { online: "本地已连接", connecting: "连接中", reconnecting: "重连中" }[connecting];
  const displayControls = room && <>
    <div className="mh-display-switch" role="group" aria-label="消息展示模式">
      {chatDisplays.map(({ id, label, title }) => <button key={id} type="button" aria-pressed={chatDisplay === id}
        title={title} onClick={() => changeChatDisplay(id)}>{label}</button>)}
    </div>
    <button type="button" className="mh-collapse-all" aria-pressed={collapseAll.collapsed}
      aria-label={collapseAll.collapsed ? "展开全部 Agent 对话" : "收起全部 Agent 对话"}
      title="一键收起/展开全部 Agent 对话" onClick={toggleCollapseAll}>
      {collapseAll.collapsed ? <ChevronsUpDown size={15} aria-hidden="true" /> : <ChevronsDownUp size={15} aria-hidden="true" />}
    </button>
  </>;
  const navigation = {
    workspaces, workspaceId, roomId, roles, theme,
    onWorkspaceChange(id: string) {
      if (id !== workspaceId) selectRoom({workspaceId:id,roomId:readPreference("myharness.last-room." + id) ?? undefined});
    },
    onDeleteWorkspace: (target: Workspace) => setDialog({ kind: "deleteWorkspace", workspace: target }),
    onOpenRemovedWorkspaces: () => {
      void loadRemovedWorkspaces().then(() => setDialog({ kind: "removedWorkspaces" }))
        .catch((error: unknown) => setAlert({ tone: "error", text: errorText(error) }));
    },
    onRoomChange(id: string) { selectRoom({ workspaceId, roomId: id }); setNav(false); },
    onThemeChange: changeTheme,
    onReading: () => setDialog({ kind: "reading" }),
    onConfigureTeam: openTeam,
    onOpenProfile: () => setProfileOpen(true),
    onManageRoles: () => setDialog({ kind: "roles" }),
  };

  return (
    <div data-chat-right={chatRight && !!room || undefined}
      className={"workspace-shell" + (sidebarCollapsed ? " sidebar-collapsed" : "") + (inspector && room ? " inspector-open" : "") + (nav ? " nav-open" : "")}>
      <Sidebar {...navigation} rooms={sidebarRooms} archivesOpen={archivesOpen} readActivity={readActivity} profile={profile}
        onAddWorkspace={() => setDialog({ kind: "workspace" })}
        onWorkspaceSettings={(workspace) => setDialog({ kind: "workspaceSettings", workspace })}
        onAddRoom={() => setDialog({ kind: "room" })}
        onRenameRoom={(room) => setDialog({ kind: "renameRoom", room })}
        onDeleteRoom={(room) => setDialog({ kind: "deleteRoom", room })}
        onArchiveRoom={(room) => { void archiveRoom(room); }}
        onToggleArchives={toggleArchives}
        onSearchResult={openRoomSearchResult}
        onInstructions={() => setInstructionsOpen(true)}
        onCollapseSidebar={toggleSidebar} />

      <header className="room-header">
        <button type="button" className="icon-button nav-toggle" aria-label="切换工作区导航" aria-expanded={nav} onClick={() => {
          if (!nav) setInspector(false);
          setNav(!nav);
        }}><Menu size={20} /></button>
        {sidebarCollapsed && <button type="button" className="icon-button sidebar-toggle" aria-label="展开侧栏"
          title="展开侧栏 (⌘\)" onClick={toggleSidebar}>
          <PanelLeftOpen size={18} />
        </button>}
        <div className="room-heading">
          {workspace && <span className="room-path" title={`${headerProject?.repoRoot ?? workspace.repoRoot} · ${headerProject?.name ?? workspace.name}`}>
            {sidebarCollapsed ? workspace.name : <><GitBranch size={13} aria-hidden="true" /><code aria-label={`项目 ${headerProject?.name ?? workspace.name}`}>{(workspace.projects?.length ?? 0) > 1 ? (headerProject?.name ?? workspace.name) + " · " : ""}{checkout && checkout.root === root ? checkout.branch : headerProject?.defaultBranch ?? workspace.defaultBranch}</code></>}
          </span>}
          {workspace && headerRoom && <ChevronRight size={11} aria-hidden="true" />}
          <h1 title={headerRoom?.title}>{headerRoom?.title ?? "工作台"}</h1>
          {selectedArchived && <span className="room-path">已归档</span>}
        </div>
        <div className="header-controls">
          <span className="connection" data-connected={connecting === "online"} role="status" title={connectionText}><i /><span>{connectionText}</span></span>
          {headline && <button className="status-badge" type="button" aria-label="查看房间状态" title="查看进展和待处理事项" onClick={openPlan} data-status={headline.status}>
            <i className="status-dot" /><span role="status" aria-label="房间状态" data-status={headline.status}>{headline.label}</span>
            {!!room?.queue?.length && <small>排队 {room.queue.length}</small>}</button>}
          {!inspector && plan.eventId && <button type="button" className="button secondary mh-header-plan" onClick={openPlan}
            aria-label={plan.proposal ? `核对方案 #${plan.proposal.seq} 和执行目标` : "查看当前方案"}>查看方案</button>}
          {workspace && <button className="icon-button mh-memory-toggle" type="button" onClick={() => setMemoryOpen(true)}
            aria-label="搜索项目记忆" title="搜索项目记忆 (⌘K 可打开命令面板)"><Search size={17} aria-hidden="true" /></button>}
          {running && <button className="button stop-button" type="button" aria-label="全部停止" title="全部停止" onClick={stop} disabled={busy || headerRoom?.status === "stopping"}>
            <Square size={12} fill="currentColor" /><span>全部停止</span>
          </button>}
          {wide && displayControls}
          {room ? <HeaderMenu onTeam={openTeam} onPalette={() => setPaletteOpen(true)} notifications={notifications} />
            : <RoomNotificationButtons controls={notifications} />}
          {room && <button className="icon-button" type="button" aria-label={terminalOpen ? "收起终端" : "打开终端"}
            title="终端（⌘J / Ctrl+J）" aria-expanded={terminalOpen} onClick={toggleTerminal}>
            <Terminal size={17} aria-hidden="true" />
          </button>}
          {room && <button className="icon-button" type="button" onClick={() => { setNav(false); setInspector(!inspector); }}
            aria-label={inspector ? "隐藏工作舞台" : "打开工作舞台"} aria-expanded={inspector} title="工作舞台 (⌘I)"><PanelRight size={18} /></button>}
        </div>
      </header>

      <main className="room-panel">
        {sourceReturn && <div className="mh-source-return">
          <button type="button" onClick={returnFromSource}><ArrowLeft size={14}/><span>返回 {sourceReturn.label}</span></button>
          <small>{workspaceId === sourceReturn.workspaceId ? "原话" : "跨工作区引用"}{source && " · #" + source.id}</small>
        </div>}
        {loadError && <div className="flash-error" role="alert">
          <CircleAlert size={17} /><span>{loadError}</span>
          <button type="button" className="button secondary" onClick={() => {
            if (catalogError) setCatalogAttempt((value) => value + 1);
            else if (roomsError) setRoomsAttempt((value) => value + 1);
            else refresh();
          }}><RefreshCw size={14} />重试</button>
        </div>}
        {(alert || notifications.latest) && <div className="mh-toast-region">
          <RoomNotificationToast controls={notifications} />
          {alert && <div className="mh-toast" data-tone={alert.tone} role={alert.tone === "error" ? "alert" : "status"}>
            {alert.tone === "error" ? <CircleAlert size={16} aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}
            <span>{alert.text}</span>
            {alert.action && <button type="button" className="button secondary" disabled={busy} onClick={() => {
              const action = alert.action;
              setAlert(undefined);
              action?.run();
            }}>{alert.action.label}</button>}
            <button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setAlert(undefined)}><X size={14} /></button>
          </div>}
        </div>}
        {room ? <>
          <Suspense fallback={<div className="workspace-empty" role="status"><p>正在加载房间消息…</p></div>}>
            <ChatTimeline key={"timeline-" + room.id} room={room} roles={roles} display={chatDisplay} operator={profile} focusedSource={source} historyTarget={historyTarget} onOpenSource={openMemoryBadge}
              onCancelQueued={cancelQueued} workTop={workTop} workRecords={workRecords} onRecords={openRecords}
              toolbar={wide ? <ConversationDock right={chatRight} move={moveConversation} /> : displayControls}
              appearance={<button type="button" className="icon-button" aria-label="字体与阅读" title="字体与阅读"
                onClick={() => setDialog({kind: "reading"})}><Type size={16} /></button>}
              stoppingTurnIds={stoppingTurns} onStopTurn={stopTurn} busy={busy}
              onLoadHistory={loadHistory} onDecide={room.taskState.processCheck ? undefined : decide} onOpenStage={openTimelineStage} collapseAllSignal={collapseAll}
              proposalId={plan.eventId} onShowPlan={openPlan} onTaskDiff={openTaskDiff}
              onSend={selectedArchived ? undefined : send} onQuote={selectedArchived ? undefined : quoteReply} />
            {selectedArchived ? <div className="mh-composer-wrap">
              <div className="mh-composer">
                <textarea className="mh-composer-input" rows={1} aria-label="发消息" disabled placeholder="房间已归档，请先点击「恢复房间」。" />
                <div className="mh-composer-bar"><button type="button" className="button secondary" disabled={busy}
                  onClick={() => { void archiveRoom(room, false); }}>恢复房间</button></div>
              </div>
            </div> : <Composer ref={composer} key={"composer-" + room.id} room={room} roles={roles} sending={busy} onSend={send}
              plan={plan} onShowPlan={openPlan} showPlanLink={!inspector} onModel={openRoleModel} />}
          </Suspense>
        </> : (
          <div className="workspace-empty">
            <div className="empty-icon">{workspace ? <MessageSquare size={29} /> : <FolderGit2 size={29} />}</div>
            <h2>{roomId ? "正在加载房间" : missingWorkspace ? "工作区不可用" : workspace ? "新建协作房间" : "添加本地工作区"}</h2>
            {!roomId && <p>{missingWorkspace ? "这个链接指向的工作区已被移除或不存在。请选择现有工作区，或恢复已移除的工作区。"
              : workspace ? "一个房间讨论一件事，方案、执行和验证都会留在这里。" : "选择一个本地 Git 仓库，为任务建立独立的工作树。"}</p>}
            {!roomId && (missingWorkspace ? <div className="p2-inline-actions">
              {workspaces[0] && <button type="button" className="button primary" onClick={() => selectRoom({ workspaceId: workspaces[0]!.id })}>打开 {workspaces[0]!.name}</button>}
              <button type="button" className="button secondary" onClick={() => {
                void loadRemovedWorkspaces().then(() => setDialog({ kind: "removedWorkspaces" }))
                  .catch((error: unknown) => setAlert({ tone: "error", text: errorText(error) }));
              }}>恢复已移除工作区</button>
            </div> : <button type="button" className="button primary" onClick={() => setDialog({ kind: workspace ? "room" : "workspace" })}>
              {workspace ? "新建房间" : "添加工作区"}
            </button>)}
          </div>
        )}
      </main>

      {inspector && room && <Suspense fallback={null}>
        <Inspector room={room} plan={plan} onEndTask={openEndTask} archived={selectedArchived} onSend={send} onResume={() => resume({ target: "organization" })}
          chatRight={chatRight} onTop={setWorkTop} onRecords={setWorkRecords}
          notices={<Notices room={room} roles={roles} onEndTask={openEndTask} busy={busy}
            onResume={resume} onAsk={() => { if (!wide) setInspector(false); composer.current?.focus(); }}
            onModel={openRoleModel} onTeam={openTeam} onDismiss={dismissNotice}
            onRecheck={() => { void roomAction("/recheck-processes", {}).catch(() => {}); }}
            onDetach={(acknowledgement) => setDialog({ kind: "detachProcesses", roomId: room.id, title: room.title, acknowledgement })} />}
          terminal={terminalOpen && <Suspense fallback={null}><TerminalDrawer key={room.id} roomId={room.id} connected={connection === "online"} update={terminalUpdate}
            repoPath={room.projectRoot ?? workspace?.repoRoot} worktreePath={room.taskState.worktreePath} onClose={() => setTerminalOpen(false)} /></Suspense>}
          onDelivery={!selectedArchived && room.taskState.inboxGroup === "merge" ? () => setDialog({ kind: "delivery", room }) : undefined}
          onDiffVisible={setDiffVisible} onLocateEvent={(id) => {
          sourceRequest.current?.abort();
          setFocusedSource(undefined);
          setHistoryTarget({ roomId: room.id, id });
          if (!wide) setInspector(false);
        }} onClose={() => setInspector(false)} onRevert={revert} onOpenSource={hit => openMemoryBadge(hit, true)}
          workspaces={workspaces}
          onOpenMemory={() => setMemoryOpen(true)} onModel={openRoleModel} busy={busy} collapsedSidebar={sidebarCollapsed}
          roles={roles} stageRequest={stageRequest} onRestored={refresh}
          deliveryActions={workspace && <div className="mh-stage-toolbar-actions">
            {room.taskState.inboxGroup === "merge" && <button type="button" className="button primary mh-stage-merge-btn" disabled={busy || room.hasActiveJob}
              onClick={() => setDialog({ kind: "delivery", room })}><GitMerge size={14} aria-hidden="true" />
              {room.taskState.deliveryTarget || room.taskState.organization?.target ? "预检合入目标分支" : "合入默认分支"}</button>}
            <button type="button" className="mh-stage-ghost-btn" title="在本地打开目录" onClick={() => {
              const id = room.taskState.worktreePath && room.taskState.taskBranch?.slice("feat/myharness-".length);
              void openDirectory(workspace.id, id).catch((error: unknown) => setAlert({ tone: "error", text: errorText(error) }));
            }}><FolderOpen size={13} aria-hidden="true" />打开目录</button>
            <button type="button" className="mh-stage-ghost-btn" title="管理任务 Worktree"
              onClick={() => setDialog({ kind: "worktrees", workspace })}><GitBranch size={13} aria-hidden="true" />Worktree</button>
            {(!room.taskState.organization || room.taskState.organization.phase === "done") && (room.taskState.taskBranch || room.taskState.organization) &&
              <button type="button" className="mh-stage-ghost-btn" title="清空当前任务状态" disabled={busy || room.hasActiveJob ||
                (room.status !== "idle" && room.status !== "paused" && room.status !== "awaiting_approval" && room.status !== "interrupted_on_restart")}
                onClick={() => { void resetTask(room.id); }}><RotateCcw size={13} aria-hidden="true" />清空任务</button>}
          </div>} />
      </Suspense>}
      <Suspense fallback={null}>
        {paletteOpen && <CommandPalette {...navigation} rooms={activeSidebarRooms}
          inspector={inspector && !!room} sidebarCollapsed={sidebarCollapsed}
          onClose={() => setPaletteOpen(false)}
          onNewRoom={() => setDialog({ kind: "room" })}
          onToggleInspector={() => { if (roomId) setInspector(!inspector); }}
          onToggleSidebar={toggleSidebar}
          onFocusComposer={() => composer.current?.focus()}
          onOpenMemory={() => setMemoryOpen(true)}
          onDiffSource={(source) => openStage({ source })}
          onOverrideRole={openRoleModel} />}
        {memoryOpen && workspace && <MemorySearch key={`${workspace.id}:${roomId ?? ""}`} workspace={workspace} rooms={sidebarRooms} roomId={roomId}
          onClose={() => setMemoryOpen(false)} onOpen={openMemorySource} />}
        {instructionsOpen && <OperatorInstructionsEditor onClose={() => setInstructionsOpen(false)} />}
        {profileOpen && <ProfileDialog profile={profile} onClose={() => setProfileOpen(false)}
          onSave={(next) => { setProfile(saveOperatorProfile(next)); setProfileOpen(false); }} />}
        {dialog && <Dialogs dialog={dialog} roles={roles} presets={presets} workspaces={workspaces} workspace={workspace} room={room} onClose={() => setDialog(undefined)}
            operatorStateReady={operatorState.ready} defaultTeam={operatorState.defaultTeam} teamRevision={operatorState.teamRevision}
            onSaveDefaultTeam={operatorState.saveDefaultTeam}
            onRegisterWorkspace={registerWorkspace} onCreateRoom={createRoom} onSaveRole={saveRole} onOverrideRole={overrideRole} onResetRoleSession={resetRoleSession}
            onRenameRoom={renameRoom} onDeleteRoom={deleteRoom} onDeleteRole={deleteRole}
            onDetachProcesses={async (id, acknowledgement) => {
              await api(roomPath(id) + "/acknowledge-processes", { body: acknowledgement });
              if (visibleRoom.current === id) refresh();
            }}
            onSaveTeam={saveTeam}
            onSaveWorkspace={saveWorkspaceSettings} onOpenDirectory={openDirectory}
            onWorktreeRemoved={() => { refresh(); setRoomsAttempt((value) => value + 1); }}
            onManageWorktrees={(workspace) => setDialog({ kind: "worktrees", workspace })} onConfirmDelivery={confirmDelivery} onEndTask={endTask}
            onRequestDeleteRole={(roleId) => setDialog({ kind: "deleteRole", roleId })}
            onHistoryArchived={() => { setRoomsAttempt((value) => value + 1); refresh(); }}
            onDeleteWorkspace={removeWorkspace} onRestoreWorkspace={restoreWorkspace}
            onLoadRemovedWorkspaces={loadRemovedWorkspaces} removedWorkspaces={removedWorkspaces} />}
      </Suspense>
    </div>
  );
}
