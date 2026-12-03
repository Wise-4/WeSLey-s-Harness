import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronRight, CircleAlert, ClipboardCheck, Command, Ellipsis, FolderGit2, FolderOpen, GitBranch, GitMerge, Menu, MessageSquare, Network, PanelLeftClose, PanelLeftOpen, PanelRight, Play, RefreshCw, Search, ShieldCheck, Square, Terminal, X } from "lucide-react";
import { resolveMessageRoutePreview, roomActivityKinds, type ApprovalScope, type ContinueTarget, type DeleteResult, type DiffSourceKind, type GitSnapshot, type PendingPlan, type RoleProfile,
  type DeliveryPreview, type DeliveryResult, type RoomActivityUpdate, type RoomStatus, type StopTurnResult, type ToolPolicy, type WorkspaceSettingsUpdate, type WsEnvelope } from "@myharness/shared";
import { api, ApiError, errorText, roomPath, workspacePath, workspaceRooms } from "./api.js";
import type { ChatDisplay, ComposerHandle } from "./Chat.js";
import type { DialogRequest } from "./Dialogs.js";
import { readOperatorProfile, readSidebarCollapsed, saveOperatorProfile, saveSidebarCollapsed, type OperatorProfile } from "./preferences.js";
import { RoomNotificationButton, useRoomNotifications } from "./RoomNotifications.js";
import { Sidebar } from "./Sidebar.js";
import { applyTheme, readTheme, type Theme } from "./themes.js";
import { currentPendingPlan, statusLabels, type MemoryHit, type MessageDraft, type OverrideInput, type PlanInput, type RoleInput, type RolePreset,
  type RoomDetail, type RoomEvent, type RoomSummary, type Workspace } from "./types.js";
import { useRoom } from "./use-room.js";

const chatDisplayKey = "myharness.chat-display";
function readChatDisplay(): ChatDisplay {
  try {
    const value = localStorage.getItem(chatDisplayKey);
    return value === "compact" || value === "full" ? value : "timeline";
  } catch {
    return "timeline";
  }
}

const selectionKey = "myharness.selection";
const Dialogs = lazy(() => import("./Dialogs.js").then(({ Dialogs }) => ({ default: Dialogs })));
const MemorySearch = lazy(() => import("./Memory.js").then(({ MemorySearch }) => ({ default: MemorySearch })));
const ProfileDialog = lazy(() => import("./Profile.js").then(({ ProfileDialog }) => ({ default: ProfileDialog })));
const LeaderSettingsDialog = lazy(() => import("./LeaderSettingsDialog.js"));
const ChatTimeline = lazy(() => import("./Chat.js").then(({ ChatTimeline }) => ({ default: ChatTimeline })));
const Composer = lazy(() => import("./Chat.js").then(({ Composer }) => ({ default: Composer })));
const Inspector = lazy(() => import("./Inspector.js").then(({ Inspector }) => ({ default: Inspector })));
const CommandPalette = lazy(() => import("./CommandPalette.js"));
const TerminalDrawer = lazy(() => import("./TerminalDrawer.js"));
interface Selection { workspaceId?: string; roomId?: string }
const readActivityKey = "myharness.rooms.read-activity";

function readRoomActivity(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(readActivityKey) ?? "{}") ?? {}; }
  catch { return {}; }
}

function mergeRoomActivity(room: RoomSummary, activity: RoomActivityUpdate | undefined): RoomSummary {
  if (!activity) return room;
  return { ...room, ...(activity.updatedAt >= room.updatedAt && { status: activity.status, updatedAt: activity.updatedAt }),
    lastActivityId: Math.max(room.lastActivityId ?? 0, activity.lastActivityId ?? 0) };
}

function HeaderMenu({ onLeader, onTools, onPalette }: { onLeader(): void; onTools(): void; onPalette(): void }) {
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
      <button type="button" role="menuitem" onClick={() => { setOpen(false); onLeader(); }}>
        <Network size={15} aria-hidden="true" /><span><strong>房间 Leader</strong><small>自动接单与方案放权</small></span>
      </button>
      <button type="button" role="menuitem" onClick={() => { setOpen(false); onTools(); }}>
        <ShieldCheck size={15} aria-hidden="true" /><span><strong>工具权限</strong><small>审批策略与工作区信任</small></span>
      </button>
      <button type="button" role="menuitem" onClick={() => { setOpen(false); onPalette(); }}>
        <Command size={15} aria-hidden="true" /><span><strong>命令面板</strong><small>快速切换与执行操作</small></span>
      </button>
    </div>}
  </div>;
}

function savedSelection(): Selection {
  const query = new URLSearchParams(window.location.search);
  const workspaceId = query.get("workspace") ?? undefined;
  const roomId = query.get("room") ?? undefined;
  if (workspaceId || roomId) return { workspaceId, roomId };
  try { return (JSON.parse(localStorage.getItem(selectionKey) ?? "{}") ?? {}) as Selection; } catch { return {}; }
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
  window.history.replaceState(null, "", url);
  try { localStorage.setItem(selectionKey, JSON.stringify(selection)); } catch { /* URL remains usable. */ }
}

function Notices({ room, roles, busy, onContinue, onOverride, onApproval, onReviewPlan, onDelegatePlan }: {
  room: RoomDetail;
  roles: RoleProfile[];
  busy: boolean;
  onContinue(roleHandle: string, action: ContinueTarget["action"]): void;
  onOverride(role: RoleProfile): void;
  onApproval(id: string, decision: "allow" | "deny", scope?: ApprovalScope): void;
  onReviewPlan(draft: PendingPlan): void;
  onDelegatePlan(): void;
}) {
  const approvals = room.pendingApprovals;
  const pendingPlan = currentPendingPlan(room);
  const paused = !pendingPlan && (room.status === "paused" || room.status === "interrupted_on_restart");
  const waiting = room.status === "awaiting_approval" && !approvals.length && !pendingPlan;
  const quota = waiting && room.events.findLast((event) => event.mandateEpoch === room.taskState.mandateEpoch &&
    ["quota_exhausted", "model_switched", "paused"].includes(event.kind))?.kind === "quota_exhausted";
  const restart = room.status === "interrupted_on_restart" ? room.events.findLast(({ kind }) => kind === "restart_detected")?.payload as {
    previousStatus?: RoomStatus; diff?: { files?: string[] }; testCommand?: string; testExitCode?: number;
  } | undefined : undefined;
  const quotaRoleId = room.continueTarget?.roleIds[0] ?? room.taskState.writerRoleId;
  const role = roles.find(({ id }) => id === quotaRoleId) ??
    roles.find(({ id }) => id === room.sessions.at(-1)?.roleId) ?? roles[0];
  const retryable = !!room.retryableTurnIds?.length;
  const canContinue = !retryable && !quota && !pendingPlan && !approvals.length && !room.hasActiveJob;
  const writer = roles.find(({ id }) => id === room.taskState.writerRoleId);
  const suspendedCode = !pendingPlan && room.taskState.taskBranch && !room.taskState.finalCommitSha && writer &&
    room.status !== "coding" && room.status !== "auditing" && room.status !== "stopping";
  const writerRoute = suspendedCode && canContinue && resolveMessageRoutePreview({ text: "继续", intent: "continue",
    roleHandle: writer.handle, continueAction: "code" }, room, roles);
  const continuation = canContinue && room.continueTarget;
  const continueRoles = continuation ? roles.filter(({ id }) => continuation.roleIds.includes(id)) : [];
  if (!approvals.length && !pendingPlan && !paused && !waiting && !suspendedCode && !continuation && room.status !== "needs_check") return null;

  return (
    <section className="room-notices" aria-label="房间状态与确认">
      {pendingPlan && <div className="notice">
        <ClipboardCheck size={18} aria-hidden="true" />
        <div className="notice-content">
          <strong>方案待采纳</strong>
          <p>审阅后可修改方案和约束。发送「可放权」可自动采纳本轮草稿。</p>
        </div>
        <div className="notice-actions">
          <button className="button primary" type="button" disabled={busy} onClick={() => onReviewPlan(pendingPlan)}>审阅方案</button>
          <button className="button secondary" type="button" disabled={busy} onClick={onDelegatePlan}>可放权</button>
        </div>
      </div>}
      {approvals.map((approval) => {
        const { toolCall, options } = approval.request;
        const requestRole = roles.find(({ id }) => id === approval.roleId);
        const canAllow = options.some(({ kind }) => kind === "allow_once");
        return (
          <div key={approval.id} className="notice decision-notice">
            <AlertTriangle size={18} aria-hidden="true" />
            <div className="notice-content">
              <strong>待审批{requestRole && " · @" + requestRole.handle}</strong>
              <p>{toolCall.title || toolCall.name || toolCall.kind || "权限请求"}</p>
              {toolCall.locations?.map(({ path }) => <code key={path} className="approval-location">{path}</code>)}
              {toolCall.rawInput != null && <details className="approval-details"><summary>查看请求详情</summary>
                <pre>{JSON.stringify(toolCall.rawInput, null, 2)}</pre>
              </details>}
            </div>
            <div className="notice-actions">
              <button className="button primary" type="button" disabled={busy || !canAllow}
                onClick={() => onApproval(approval.id, "allow", "once")}>允许本次</button>
              {approval.workspaceScopeAvailable && <button className="button secondary" type="button" disabled={busy || !canAllow}
                onClick={() => onApproval(approval.id, "allow", "workspace")}>本工作区信任该工具</button>}
              <button className="button secondary" type="button" disabled={busy} onClick={() => onApproval(approval.id, "deny")}>拒绝</button>
            </div>
          </div>
        );
      })}
      {(paused || waiting || room.status === "needs_check" || continuation && continuation.action === "discuss") && (
        <div className="notice">
          <AlertTriangle size={18} aria-hidden="true" />
          <div className="notice-content">
            <strong>{quota ? "模型额度已用尽" : statusLabels[room.status]}</strong>
            {room.status === "interrupted_on_restart" ? <dl className="restart-summary">
              <div><dt>中断前阶段</dt><dd>{restart?.previousStatus ? statusLabels[restart.previousStatus] : "未知"}</dd></div>
              <div><dt>已改文件</dt><dd>{restart?.diff?.files?.length ?? (room.taskState.worktreePath ? "待核对" : 0)}</dd></div>
              <div><dt>测试</dt><dd>{restart?.testExitCode === 0 ? "通过" : restart?.testExitCode !== undefined
                ? `未通过（${restart.testExitCode}）` : restart?.testCommand || room.taskState.test ? "暂无结果" : "未配置"}</dd></div>
            </dl> : <p>{room.taskState.pauseReason || (waiting ? "等待确认后继续。" : "已保留当前工作区现场。")}</p>}
            {quota && <p>为当前聊天选择模型后继续。</p>}
          </div>
          <div className="notice-actions">
            {quota && role && <button className="button secondary" type="button" onClick={() => onOverride(role)}>本聊天切模</button>}
            {continuation && continuation.action === "discuss" && continueRoles.map((target) => <button key={target.id} className="button secondary" type="button"
              disabled={busy} onClick={() => onContinue(target.handle, "discuss")}><Play size={15} />继续 @{target.handle} 的只读回合</button>)}
            {continuation && continuation.action === "code" && !suspendedCode && continueRoles.map((target) => <button key={target.id} className="button secondary" type="button"
              disabled={busy} onClick={() => onContinue(target.handle, "code")}><Play size={15} />继续 @{target.handle} 的编码任务</button>)}
          </div>
        </div>
      )}
      {suspendedCode && <div className="notice notice-code-task">
        <GitBranch size={18} aria-hidden="true" />
        <div className="notice-content">
          <strong>挂起的编码任务</strong>
          <p>@{writer.handle} · <code>{room.taskState.taskBranch}</code></p>
        </div>
        {writerRoute && writerRoute.kind === "continue" && writerRoute.target.action === "code" && <button className="button secondary" type="button" disabled={busy}
          onClick={() => onContinue(writer.handle, "code")}><Play size={15} />继续 @{writer.handle} 的编码任务</button>}
      </div>}
    </section>
  );
}

export function App() {
  const [chatDisplay, setChatDisplay] = useState(readChatDisplay);
  const [selection, setSelection] = useState(savedSelection);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [roles, setRoles] = useState<RoleProfile[]>([]);
  const [presets, setPresets] = useState<RolePreset[]>([]);
  const [roomLists, setRoomLists] = useState<{ workspaceId: string; rooms: RoomSummary[] }>();
  const [catalogReady, setCatalogReady] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [roomsError, setRoomsError] = useState("");
  const [roomsAttempt, setRoomsAttempt] = useState(0);
  const [readActivity, setReadActivity] = useState(readRoomActivity);
  const [dialog, setDialog] = useState<DialogRequest>();
  const [leaderSettingsRoomId, setLeaderSettingsRoomId] = useState<string>();
  const [inspector, setInspector] = useState(window.innerWidth >= 1100);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarCollapsed);
  const [profile, setProfile] = useState<OperatorProfile>(readOperatorProfile);
  const [profileOpen, setProfileOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [diffSourceRequest, setDiffSourceRequest] = useState<{ source: DiffSourceKind; roomId: string; nonce: number }>();
  const [nav, setNav] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const composer = useRef<ComposerHandle>(null);
  const stoppingById = useRef(new Set<string>());
  const [stoppingTurns, setStoppingTurns] = useState<ReadonlySet<string>>(() => new Set());
  const [alert, setAlert] = useState<{ text: string; tone: "error" | "success"; action?: { label: string; run(): void } }>();
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [focusedSource, setFocusedSource] = useState<RoomEvent>();
  const sourceRequest = useRef<AbortController | undefined>(undefined);
  const workspace = workspaces.find(({ id }) => id === selection.workspaceId) ?? workspaces[0];
  const workspaceId = workspace?.id;
  const rooms = roomLists?.workspaceId === workspaceId ? roomLists?.rooms ?? [] : [];
  const selectedRoom = rooms.find(({ id }) => id === selection.roomId) ?? rooms[0];
  const source = focusedSource?.workspaceId === workspaceId && focusedSource?.roomId === selection.roomId ? focusedSource : undefined;
  const roomId = source?.roomId ?? selectedRoom?.id;
  const notifications = useRoomNotifications(roomId);
  const { room, connection, error: roomError, refresh, loadHistory, terminalUpdate } = useRoom(roomId, inspector, notifications.observe);
  const visibleRoom = useRef(roomId);

  useEffect(() => { visibleRoom.current = roomId; }, [roomId]);

  const observedActivity = Math.max(room?.lastActivityId ?? 0, selectedRoom?.id === roomId ? selectedRoom?.lastActivityId ?? 0 : 0,
    room?.events.findLast(({ kind }) => roomActivityKinds.some((item) => item === kind))?.id ?? 0);
  useEffect(() => {
    if (!roomId || !observedActivity) return;
    const read = () => {
      if (document.visibilityState === "hidden") return;
      setReadActivity((current) => observedActivity > (current[roomId] ?? 0) ? { ...current, [roomId]: observedActivity } : current);
    };
    read();
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, [roomId, observedActivity]);
  useEffect(() => {
    try { localStorage.setItem(readActivityKey, JSON.stringify(readActivity)); } catch { /* Room state is still tracked in this page. */ }
  }, [readActivity]);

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
    setRoomsError("");
    if (!workspaceId) return;
    let request: AbortController | undefined;
    let timer: number | undefined;
    let retry: number | undefined;
    let socket: WebSocket | undefined;
    let closed = false;
    const activity = new Map<string, RoomActivityUpdate>();
    function connectActivity() {
      const url = new URL("/ws", window.location.href);
      url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("workspaceId", workspaceId!);
      const client = new WebSocket(url);
      socket = client;
      client.onmessage = ({ data }) => {
        if (closed || socket !== client || typeof data !== "string") return;
        try {
          const envelope = JSON.parse(data) as WsEnvelope;
          if (envelope.type !== "workspace.room_activity") return;
          const { roomId, payload } = envelope;
          const previous = activity.get(roomId);
          const next = { ...previous, ...payload as RoomActivityUpdate };
          activity.set(roomId, next);
          setRoomLists((current) => current && current.workspaceId === workspaceId ? {
            ...current, rooms: current.rooms.map((room) => room.id === roomId ? mergeRoomActivity(room, next) : room),
          } : current);
        } catch { /* Drop malformed activity frames. */ }
      };
      client.onclose = () => { if (!closed) retry = window.setTimeout(connectActivity, 4000); };
    }
    function load() {
      if (request || document.visibilityState === "hidden") return;
      const controller = new AbortController();
      request = controller;
      void api<RoomSummary[]>(workspaceRooms(workspaceId!), { signal: controller.signal }).then((values) => {
        if (!controller.signal.aborted) {
          setRoomLists({ workspaceId: workspaceId!, rooms: values.map((room) => mergeRoomActivity(room, activity.get(room.id))) });
          setRoomsError("");
        }
      }).catch((error: unknown) => {
        if (!controller.signal.aborted) setRoomsError(errorText(error));
      }).finally(() => { if (request === controller) request = undefined; });
    }
    function updatePolling() {
      window.clearInterval(timer);
      if (document.visibilityState === "hidden") {
        request?.abort();
        request = undefined;
        return;
      }
      load();
      timer = window.setInterval(load, 5700);
    }
    updatePolling();
    connectActivity();
    document.addEventListener("visibilitychange", updatePolling);
    return () => {
      closed = true;
      window.clearTimeout(retry);
      if (socket?.readyState === WebSocket.CONNECTING) socket.onopen = () => socket?.close();
      else socket?.close();
      request?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", updatePolling);
    };
  }, [workspaceId, roomsAttempt]);

  useEffect(() => {
    if (catalogReady && (!workspaceId || roomLists?.workspaceId === workspaceId)) {
      storeSelection({ workspaceId, roomId });
    }
  }, [catalogReady, workspaceId, roomId, roomLists?.workspaceId]);

  useEffect(() => {
    setAlert(undefined);
  }, [roomId]);

  useEffect(() => {
    if (!alert) return;
    const timer = window.setTimeout(() => setAlert(undefined), alert.action ? 12000 : alert.tone === "error" ? 8000 : 4500);
    return () => window.clearTimeout(timer);
  }, [alert]);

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
      if (mod && !event.altKey && key === "b") {
        event.preventDefault();
        setSidebarCollapsed((current) => {
          saveSidebarCollapsed(!current);
          return !current;
        });
        return;
      }
      if (mod && !event.altKey && key === "j") {
        if (!roomId) return;
        event.preventDefault();
        setTerminalOpen((open) => !open);
        return;
      }
      if (mod && !event.altKey && (key === "i" || event.key === ".")) {
        if (!roomId) return;
        event.preventDefault();
        setInspector((open) => !open);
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
  }, [roomId, paletteOpen, nav, inspector]);

  useEffect(() => () => sourceRequest.current?.abort(), []);

  function selectRoom(selection: Selection) {
    sourceRequest.current?.abort();
    setFocusedSource(undefined);
    setSelection(selection);
  }

  async function openMemorySource(hit: MemoryHit, callerSignal?: AbortSignal): Promise<void> {
    const id = hit.sourceEventId;
    if (!workspaceId || id === undefined) throw new Error("这条记忆尚无可定位的原话。");
    sourceRequest.current?.abort();
    const controller = new AbortController();
    sourceRequest.current = controller;
    const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
    try {
      const event = await api<RoomEvent>(`/workspaces/${encodeURIComponent(workspaceId)}/events/${id}`, { signal });
      if (signal.aborted) return;
      if (event.id !== id || event.workspaceId !== workspaceId || (hit.roomId && event.roomId !== hit.roomId)) {
        throw new Error("原话与该记忆的房间信息不一致。");
      }
      setMemoryOpen(false);
      setFocusedSource(event);
      setSelection({ workspaceId, roomId: event.roomId });
      if (!rooms.some(({ id }) => id === event.roomId)) setRoomsAttempt((value) => value + 1);
      setNav(false);
      if (window.matchMedia("(max-width: 900px)").matches) setInspector(false);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 404) throw new Error("当前工作区中找不到这条原话。");
      throw error;
    } finally {
      if (sourceRequest.current === controller) sourceRequest.current = undefined;
    }
  }

  function openMemoryBadge(hit: MemoryHit) {
    setAlert(undefined);
    void openMemorySource(hit).catch((error: unknown) => setAlert({ tone: "error", text: errorText(error) }));
  }

  async function roomAction(path: string, body: unknown, success?: string, method?: "DELETE") {
    if (!roomId || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setAlert(undefined);
    try {
      await api(roomPath(roomId) + path, { body, method });
      if (visibleRoom.current === roomId) {
        if (success) setAlert({ tone: "success", text: success });
        refresh();
      }
    } catch (error) {
      const message = path === "/revert-turn" && error instanceof ApiError && error.status === 409
        ? "回退冲突：停止后工作树或暂存区发生变更，已保留现场。"
        : errorText(error);
      if (visibleRoom.current === roomId) setAlert({ tone: "error", text: message });
      throw error;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function registerWorkspace(input: { name: string; repoRoot: string }): Promise<"created" | "existing"> {
    const existing = workspaces.find(({ repoRoot }) => repoRoot === input.repoRoot);
    if (existing) {
      selectRoom({ workspaceId: existing.id });
      return "existing";
    }
    try {
      const created = await api<Workspace>("/workspaces", { body: input });
      setWorkspaces((current) => current.some(({ id }) => id === created.id) ? current : [...current, created]);
      selectRoom({ workspaceId: created.id });
      return "created";
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      const refreshed = await api<Workspace[]>("/workspaces").catch(() => undefined);
      const existing = refreshed?.find(({ repoRoot }) => repoRoot === input.repoRoot);
      if (!refreshed || !existing) throw error;
      setWorkspaces(refreshed);
      selectRoom({ workspaceId: existing.id });
      return "existing";
    }
  }

  async function createRoom(title: string) {
    if (!workspaceId) return;
    const created = await api<RoomSummary>(workspaceRooms(workspaceId), { body: { title } });
    setRoomLists((current) => ({
      workspaceId, rooms: [created, ...(current?.workspaceId === workspaceId ? current.rooms.filter(({ id }) => id !== created.id) : [])],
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

  async function saveToolPolicy(id: string, toolPolicy: ToolPolicy) {
    await api<RoomSummary>(roomPath(id), { method: "PATCH", body: { toolPolicy } });
    if (visibleRoom.current === id) refresh();
  }

  async function saveWorkspaceSettings(id: string, input: WorkspaceSettingsUpdate) {
    const updated = await api<Workspace>(workspacePath(id), { method: "PATCH", body: input });
    setWorkspaces((values) => values.map((item) => item.id === id ? updated : item));
  }

  async function openDirectory(id: string, worktreeId?: string) {
    await api(workspacePath(id) + "/open", { body: { worktreeId } });
  }

  async function confirmDelivery(id: string, preview: DeliveryPreview) {
    const result = await api<DeliveryResult>(roomPath(id) + "/delivery/merge", {
      body: { expectedDefaultHead: preview.defaultHead, expectedTaskHead: preview.taskHead },
    });
    if (visibleRoom.current === id) refresh();
    setAlert({ tone: "success", text: `已合入 ${result.defaultBranch} · ${result.commitSha.slice(0, 12)}`,
      action: { label: "开始新任务", run: () => { void resetTask(id); } } });
  }

  async function resetTask(id: string) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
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
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function deleteRoom(id: string) {
    await api<DeleteResult>(roomPath(id), { method: "DELETE" });
    setRoomLists((current) => current && ({ ...current, rooms: current.rooms.filter((item) => item.id !== id) }));
    if (visibleRoom.current === id) selectRoom({ workspaceId });
    setRoomsAttempt((value) => value + 1);
  }

  async function deleteRole(id: string) {
    await api<DeleteResult>("/roles/" + encodeURIComponent(id), { method: "DELETE" });
    setRoles((current) => current.filter((role) => role.id !== id));
  }

  async function stopTurn(turnId: string) {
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
  }

  async function overrideRole(roleId: string, input: OverrideInput) {
    await roomAction("/roles/" + encodeURIComponent(roleId) + "/override", input, "已更新当前聊天的模型设置。");
  }

  async function adoptPlan(input: PlanInput) {
    await roomAction("/plans/adopt", input);
  }

  const openOverride = (role: RoleProfile) => setDialog({ kind: "override", roleId: role.id });
  const openRoleModel = (role: RoleProfile) => roomId
    ? setDialog({ kind: "override", roleId: role.id })
    : setDialog({ kind: "roles", roleId: role.id });
  const toggleSidebar = () => {
    setSidebarCollapsed((current) => {
      saveSidebarCollapsed(!current);
      return !current;
    });
  };
  const changeTheme = (value: Theme) => { applyTheme(value); setTheme(value); };
  const openDiffSource = (source: DiffSourceKind) => {
    if (!roomId) return;
    setInspector(true);
    setDiffSourceRequest((current) => ({ source, roomId, nonce: (current?.nonce ?? 0) + 1 }));
  };
  const send = (draft: MessageDraft) => roomAction("/messages", draft);
  const cancelQueued = (id?: string) => {
    void roomAction(id === undefined ? "/queue" : "/queue/" + encodeURIComponent(id), undefined, undefined, "DELETE").catch(() => {});
  };
  const continueWork = (roleHandle: string, continueAction: ContinueTarget["action"]) => {
    void roomAction("/messages", { text: "继续", intent: "continue", roleHandle, continueAction }).catch(() => {});
  };
  const retryTurn = (turnId: string, trustGrantKey?: string) => {
    void roomAction(`/turns/${encodeURIComponent(turnId)}/retry`, { trustGrantKey }).catch(() => {});
  };
  const delegatePlan = () => { void roomAction("/messages", { text: "可放权" }).catch(() => {}); };
  const stop = () => { void roomAction("/stop", {}).catch(() => {}); };
  const revert = (expected: GitSnapshot) => { void roomAction("/revert-turn", { expected }, "已退回本轮修改前。").catch(() => {}); };
  const approval = (id: string, decision: "allow" | "deny", scope?: ApprovalScope) => {
    void roomAction("/approvals/" + encodeURIComponent(id), { decision, scope }).catch(() => {});
  };
  const headerRoom = room ?? (selectedRoom?.id === roomId ? selectedRoom : undefined);
  const pendingPlan = currentPendingPlan(headerRoom);
  const running = headerRoom && (["coding", "discussing", "auditing", "stopping"].includes(headerRoom.status) ||
    headerRoom.status === "awaiting_approval" && !!room?.pendingApprovals.length);
  const sidebarRooms = room && !rooms.some(({ id }) => id === room.id)
    ? [room, ...rooms] : rooms.map((listed) => room?.id === listed.id ? room : listed);
  const loadError = catalogError || roomsError || roomError;
  const connecting = roomId ? connection : catalogReady ? "online" : "connecting";
  const connectionText = { online: "本地已连接", connecting: "连接中", reconnecting: "重连中" }[connecting];

  return (
    <div className={"workspace-shell" + (sidebarCollapsed ? " sidebar-collapsed" : "") + (inspector && room ? " inspector-open" : "") + (nav ? " nav-open" : "")}>
      <Sidebar workspaces={workspaces} rooms={sidebarRooms} workspaceId={workspaceId} roomId={roomId}
        roles={roles} readActivity={readActivity} activeRoleIds={room?.activeRoleIds ?? room?.liveTurns.map(({ roleId }) => roleId) ?? []} approvalCount={room?.pendingApprovals.length ?? 0}
        theme={theme} profile={profile} room={room} onThemeChange={changeTheme}
        onWorkspaceChange={(id) => { if (id !== workspaceId) selectRoom({ workspaceId: id }); }}
        onRoomChange={(id) => { selectRoom({ workspaceId, roomId: id }); setNav(false); }}
        onAddWorkspace={() => setDialog({ kind: "workspace" })}
        onWorkspaceSettings={(workspace) => setDialog({ kind: "workspaceSettings", workspace })}
        onAddRoom={() => setDialog({ kind: "room" })}
        onRenameRoom={(room) => setDialog({ kind: "renameRoom", room })}
        onDeleteRoom={(room) => setDialog({ kind: "deleteRoom", room })}
        onMention={(handle) => { composer.current?.insertMention(handle); setNav(false); }}
        onConfigureRole={(role) => setDialog({ kind: "roles", roleId: role.id })}
        onOverrideRole={openRoleModel}
        onOpenProfile={() => setProfileOpen(true)}
        onManageRoles={() => setDialog({ kind: "roles" })} />

      <main className="room-panel">
        <header className="room-header">
          <button type="button" className="icon-button nav-toggle" aria-label="切换工作区导航" aria-expanded={nav} onClick={() => {
            if (!nav) setInspector(false);
            setNav(!nav);
          }}><Menu size={20} /></button>
          <button type="button" className="icon-button sidebar-toggle" aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            aria-expanded={!sidebarCollapsed} title={sidebarCollapsed ? "展开侧栏" : "收起侧栏"} onClick={toggleSidebar}>
            {sidebarCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
          </button>
          <div className="room-heading">
            {workspace && <span className="room-path" title={workspace.repoRoot}>{workspace.name}</span>}
            {workspace && headerRoom && <ChevronRight size={11} aria-hidden="true" />}
            <h1>{headerRoom?.title ?? "工作台"}</h1>
          </div>
          <div className="header-controls">
            <span className="connection" data-connected={connecting === "online"} role="status"><i />{connectionText}</span>
            {headerRoom && <span className="status-badge" data-status={room?.retryableTurnIds?.length ? "paused" : headerRoom.status}>
              <i className="status-dot" />{room?.retryableTurnIds?.length ? "等待重试" : pendingPlan ? "待采纳" : statusLabels[headerRoom.status]}</span>}
            {workspace && <button className="icon-button mh-memory-toggle" type="button" onClick={() => setMemoryOpen(true)}
              aria-label="搜索项目记忆" title="搜索项目记忆 (⌘K 可打开命令面板)"><Search size={17} aria-hidden="true" /></button>}
            {(running || pendingPlan) && <button className="button stop-button" type="button" onClick={stop} disabled={busy || headerRoom?.status === "stopping"}>
              <Square size={12} fill="currentColor" />{pendingPlan && !running ? "取消草稿" : "全部停止"}
            </button>}
            {room && <select className="mh-chat-display" aria-label="消息展示模式" value={chatDisplay} onChange={(event) => {
              const value = event.currentTarget.value as ChatDisplay;
              setChatDisplay(value);
              try { localStorage.setItem(chatDisplayKey, value); } catch { /* 仅保留当前页面的选择。 */ }
            }}>
              <option value="timeline">时间线</option>
              <option value="compact">精简</option>
              <option value="full">完整</option>
            </select>}
            <RoomNotificationButton controls={notifications} />
            {room && <HeaderMenu onLeader={() => setLeaderSettingsRoomId(room.id)}
              onTools={() => setDialog({ kind: "toolSettings", room })} onPalette={() => setPaletteOpen(true)} />}
            {room && <button className="icon-button" type="button" aria-label={terminalOpen ? "收起终端" : "打开终端"}
              title="终端（⌘J / Ctrl+J）" aria-expanded={terminalOpen} onClick={() => setTerminalOpen((open) => !open)}>
              <Terminal size={17} aria-hidden="true" />
            </button>}
            {room && <button className="icon-button inspection-toggle" type="button" onClick={() => { setNav(false); setInspector(!inspector); }}
              aria-label={inspector ? "隐藏检视台" : "打开检视台"} aria-expanded={inspector} title="检视台 (⌘I)"><PanelRight size={18} /></button>}
          </div>
        </header>

        {loadError && <div className="flash flash-error" role="alert">
          <CircleAlert size={17} /><span>{loadError}</span>
          <button type="button" className="button secondary" onClick={() => {
            if (catalogError) setCatalogAttempt((value) => value + 1);
            else if (roomsError) setRoomsAttempt((value) => value + 1);
            else refresh();
          }}><RefreshCw size={14} />重试</button>
        </div>}
        {alert && <div className="mh-toast-region" aria-live="polite">
          <div className="mh-toast" data-tone={alert.tone} role={alert.tone === "error" ? "alert" : "status"}>
            {alert.tone === "error" ? <CircleAlert size={16} aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}
            <span>{alert.text}</span>
            {alert.action && <button type="button" className="button secondary" disabled={busy} onClick={() => {
              const action = alert.action;
              setAlert(undefined);
              action?.run();
            }}>{alert.action.label}</button>}
            <button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setAlert(undefined)}><X size={14} /></button>
          </div>
        </div>}
        {room ? <>
          <Notices room={room} roles={roles} busy={busy} onContinue={continueWork} onOverride={openOverride} onApproval={approval}
            onReviewPlan={(draft) => setDialog({ kind: "pendingPlan", draft })} onDelegatePlan={delegatePlan} />
          <Suspense fallback={<div className="workspace-empty" role="status"><p>正在加载房间消息…</p></div>}>
            <ChatTimeline key={"timeline-" + room.id} room={room} roles={roles} display={chatDisplay} operator={profile} focusedSource={source} onOpenSource={openMemoryBadge}
              stoppingTurnIds={stoppingTurns} onStopTurn={(turnId) => { void stopTurn(turnId); }} onRetry={retryTurn} retryBusy={busy}
              onLoadHistory={loadHistory}
              onAdopt={(event) => setDialog({ kind: "plan", event })} />
            <Composer ref={composer} key={"composer-" + room.id} room={room} roles={roles} sending={busy} onSend={send}
              onCancelQueued={cancelQueued} />
          </Suspense>
        </> : (
          <div className="workspace-empty">
            <div className="empty-icon">{workspace ? <MessageSquare size={29} /> : <FolderGit2 size={29} />}</div>
            <h2>{roomId ? "正在加载房间" : workspace ? "新建协作房间" : "添加本地工作区"}</h2>
            {!roomId && <p>{workspace ? "在房间里用 @ 点名角色，讨论方案或直接开工。" : "选择一个本地 Git 仓库，为讨论、编辑和审计保留独立的工作现场。"}</p>}
            {!roomId && <button type="button" className="button primary" onClick={() => setDialog({ kind: workspace ? "room" : "workspace" })}>
              {workspace ? "新建房间" : "添加工作区"}
            </button>}
          </div>
        )}
        {terminalOpen && room && <Suspense fallback={null}>
          <TerminalDrawer key={room.id} roomId={room.id} connected={connection === "online"} update={terminalUpdate}
            repoPath={workspace?.repoRoot} worktreePath={room.taskState.worktreePath} onClose={() => setTerminalOpen(false)} />
        </Suspense>}
      </main>

      {inspector && room && <Suspense fallback={null}>
        <Inspector room={room} onClose={() => setInspector(false)} onRevert={revert} onOpenSource={openMemoryBadge} busy={busy}
          roles={roles} sourceRequest={diffSourceRequest} onRestored={refresh} onComposeReview={(text) => {
            composer.current?.insertReviewDraft(text, room.taskState.worktreePath ? room.taskState.finalCommitSha : undefined);
            if (window.matchMedia("(max-width: 900px)").matches) setInspector(false);
          }}
          deliveryActions={workspace && <div className="p2-inspector-actions">
            <button type="button" className="button secondary" onClick={() => {
              const id = room.taskState.worktreePath?.split(/[\\/]/u).at(-1);
              void openDirectory(workspace.id, id).catch((error: unknown) => setAlert({ tone: "error", text: errorText(error) }));
            }}><FolderOpen size={15} aria-hidden="true" />在本地打开目录</button>
            {room.taskState.finalCommitSha && <button type="button" className="button secondary" disabled={busy || room.hasActiveJob}
              onClick={() => setDialog({ kind: "delivery", room })}><GitMerge size={15} aria-hidden="true" />合入默认分支</button>}
            {(room.plan || room.taskState.activePlanSummary || room.taskState.writerRoleId || room.taskState.taskBranch ||
              room.taskState.worktreePath || room.taskState.finalCommitSha || room.taskState.pendingPlan) &&
              <button type="button" className="button secondary" disabled={busy || room.hasActiveJob ||
                (room.status !== "idle" && room.status !== "paused" && room.status !== "awaiting_approval" && room.status !== "interrupted_on_restart")}
                onClick={() => { void resetTask(room.id); }}>清空任务状态</button>}
            <button type="button" className="button secondary" onClick={() => setDialog({ kind: "worktrees", workspace })}>Worktree 管理</button>
          </div>} />
      </Suspense>}
      <Suspense fallback={null}>
        {paletteOpen && <CommandPalette workspaces={workspaces} workspaceId={workspaceId} rooms={sidebarRooms} roomId={roomId}
          theme={theme} inspector={inspector && !!room} sidebarCollapsed={sidebarCollapsed}
          onClose={() => setPaletteOpen(false)}
          onWorkspaceChange={(id) => { if (id !== workspaceId) selectRoom({ workspaceId: id }); }}
          onRoomChange={(id) => { selectRoom({ workspaceId, roomId: id }); setNav(false); }}
          onNewRoom={() => setDialog({ kind: "room" })}
          onToggleInspector={() => { if (roomId) setInspector((open) => !open); }}
          onToggleSidebar={toggleSidebar}
          onThemeChange={changeTheme}
          onFocusComposer={() => composer.current?.focus()}
          onOpenMemory={() => setMemoryOpen(true)}
          onManageRoles={() => setDialog({ kind: "roles" })}
          onOpenProfile={() => setProfileOpen(true)}
          onDiffSource={openDiffSource} />}
        {memoryOpen && workspace && <MemorySearch key={`${workspace.id}:${roomId ?? ""}`} workspace={workspace} rooms={sidebarRooms} roomId={roomId}
          onClose={() => setMemoryOpen(false)} onOpen={openMemorySource} />}
        {profileOpen && <ProfileDialog profile={profile} onClose={() => setProfileOpen(false)}
          onSave={(next) => { setProfile(saveOperatorProfile(next)); setProfileOpen(false); }} />}
        {room && room.id === leaderSettingsRoomId && <LeaderSettingsDialog room={room} roles={roles} onClose={() => setLeaderSettingsRoomId(undefined)}
          onSave={async (body) => {
            await api<RoomSummary>(roomPath(room.id), { method: "PATCH", body });
            if (visibleRoom.current === room.id) refresh();
          }} />}
        {dialog && <Dialogs dialog={dialog} roles={roles} presets={presets} workspaces={workspaces} room={room} onClose={() => setDialog(undefined)}
            onRegisterWorkspace={registerWorkspace} onCreateRoom={createRoom} onSaveRole={saveRole} onOverrideRole={overrideRole} onAdoptPlan={adoptPlan}
            onRenameRoom={renameRoom} onDeleteRoom={deleteRoom} onDeleteRole={deleteRole}
            onSaveToolPolicy={saveToolPolicy}
            onSaveWorkspace={saveWorkspaceSettings} onOpenDirectory={openDirectory}
            onWorktreeRemoved={() => { refresh(); setRoomsAttempt((value) => value + 1); }}
            onManageWorktrees={(workspace) => setDialog({ kind: "worktrees", workspace })} onConfirmDelivery={confirmDelivery}
            onRequestDeleteRole={(roleId) => setDialog({ kind: "deleteRole", roleId })} />}
      </Suspense>
    </div>
  );
}
