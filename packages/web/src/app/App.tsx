import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Type } from "lucide-react";
import { isRoomActivity } from "@myharness/shared";
import { api, errorText, roomPath } from "../shared/api.js";
import { AppHeader, ConversationDock, DisplayControls } from "./AppChrome.js";
import { Notices, RoomPanelStatus, WorkspaceEmpty } from "./AppNotices.js";
import { RoomWorkbench } from "./AppWorkbench.js";
import { ReturnSummary, useReturnWindow } from "./ReturnSummary.js";
import { DeliveryHost } from "./DeliveryHost.js";
import { mergeRoomActivity, storeSelection, type HistoryTarget } from "./app-model.js";
import type { ComposerHandle } from "../chat/Composer.js";
import { forgetRoomDraft } from "../chat/room-drafts.js";
import { readPreference, saveOperatorProfile, savePreference } from "../shared/preferences.js";
import { useRoomNotifications } from "./RoomNotifications.js";
import { Sidebar } from "./Sidebar.js";
import { roomHeadline, type RoomEvent, type Workspace } from "../shared/types.js";
import { useAppUi } from "./use-app-ui.js";
import { useOperatorState } from "./use-operator-state.js";
import { useProposal } from "../shared/use-proposal.js";
import { useRoom } from "../shared/use-room.js";
import { useRoomActions } from "./use-room-actions.js";
import { useSourceNavigation } from "./use-source-navigation.js";
import { useWorkspaceActions } from "./use-workspace-actions.js";
import { useWorkspaceActivity } from "./use-workspace-activity.js";
import { useBranchCheckout, useWorkspaceData } from "./use-workspace-data.js";
import "../styles/workbench.css";

const Dialogs = lazy(() => import("../settings/Dialogs.js").then(({ Dialogs }) => ({ default: Dialogs })));
const MemorySearch = lazy(() => import("../memory/Memory.js").then(({ MemorySearch }) => ({ default: MemorySearch })));
const ProfileDialog = lazy(() => import("../settings/Profile.js").then(({ ProfileDialog }) => ({ default: ProfileDialog })));
const OperatorInstructionsEditor = lazy(() => import("../settings/OperatorInstructions.js").then(({ OperatorInstructionsEditor }) => ({ default: OperatorInstructionsEditor })));
const CommandPalette = lazy(() => import("./CommandPalette.js"));

export function App() {
  const workspaceData = useWorkspaceData();
  const {
    selection, setSelection, setArchiveWorkspace,
    workspaces, setWorkspaces, removedWorkspaces, setRemovedWorkspaces,
    roles, setRoles, presets, setRoomLists,
    catalogReady, catalogError, roomsError,
    workspace, missingWorkspace, workspaceId, archivesOpen,
    roomListReady, archivedSelectionLoading, selectedRoom, rooms,
  } = workspaceData;
  const [focusedSource, setFocusedSource] = useState<RoomEvent>();
  const source = focusedSource?.workspaceId === workspaceId && focusedSource?.roomId === selection.roomId ? focusedSource : undefined;
  const searchRoomId = selection.workspaceId === workspaceId && selection.searchResult ? selection.roomId : undefined;
  const roomId = source?.roomId ?? searchRoomId ?? selectedRoom?.id;
  const ui = useAppUi({ roomId });
  const { recordsOpen, setRecordsOpen } = ui;
  const [historyTarget, setHistoryTarget] = useState<HistoryTarget>();
  const { room, connection, snapshotReady, error: roomError, refresh, forgetRoom, loadHistory, terminalUpdate } =
    useRoom(roomId, ui.inspector && ui.diffVisible, historyTarget ?? source);
  const plan = useProposal(room?.openingHistory ? undefined : room);
  const operatorState = useOperatorState();
  const composer = useRef<ComposerHandle>(null);
  const [deliveryTarget, setDeliveryTarget] = useState<{ workspaceId: string; roomId: string; routeKey: string }>();
  const deliveryReturnFocus = useRef<HTMLElement | undefined>(undefined);
  const deliveryFocus = useRef<"return" | "composer" | undefined>(undefined);
  const deliveryTargetRef = useRef<typeof deliveryTarget>(undefined);
  deliveryTargetRef.current = deliveryTarget;
  const activeRoom = useRef({ workspaceId, roomId: room?.id });
  activeRoom.current = { workspaceId, roomId: room?.id };
  const deliveryRouteKey = [
    workspaceId ?? "",
    roomId ?? "",
    selection.searchResult ? "search" : "room",
    source?.id ?? "",
    historyTarget?.roomId ?? "",
    historyTarget?.id ?? "",
  ].join(":");
  const deliveryOpen = !!room && room.id === roomId && !!deliveryTarget && deliveryTarget.workspaceId === workspaceId &&
    deliveryTarget.roomId === room.id && deliveryTarget.routeKey === deliveryRouteKey;
  useEffect(() => {
    if (!deliveryTarget || deliveryOpen) return;
    deliveryFocus.current = "return";
    setDeliveryTarget(undefined);
  }, [deliveryOpen, deliveryTarget]);
  useEffect(() => {
    if (deliveryTarget) return;
    const focus = deliveryFocus.current;
    deliveryFocus.current = undefined;
    if (focus === "composer") {
      deliveryReturnFocus.current = undefined;
      const targetRoomId = activeRoom.current.roomId;
      const focusComposer = () => {
        if (composer.current) composer.current.focus();
        else document.querySelector<HTMLElement>(".room-panel .mh-composer-input")?.focus({ preventScroll: true });
      };
      focusComposer();
      window.requestAnimationFrame(() => {
        if (activeRoom.current.roomId === targetRoomId && document.activeElement === document.body) focusComposer();
      });
      return;
    }
    const target = deliveryReturnFocus.current;
    deliveryReturnFocus.current = undefined;
    if (focus === "return" && target?.isConnected) target.focus({ preventScroll: true });
  }, [deliveryTarget]);
  const currentRoomId = room?.id;
  const openDelivery = useCallback(() => {
    if (!currentRoomId || currentRoomId !== roomId || !workspaceId) return;
    deliveryFocus.current = undefined;
    deliveryReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    setDeliveryTarget({ workspaceId, roomId: currentRoomId, routeKey: deliveryRouteKey });
  }, [deliveryRouteKey, currentRoomId, roomId, workspaceId]);
  const closeDelivery = useCallback((focus?: "return" | "composer") => {
    deliveryFocus.current = focus;
    if (focus !== "return") deliveryReturnFocus.current = undefined;
    setDeliveryTarget(undefined);
  }, []);
  const listedRoom = rooms.find(({ id }) => id === roomId);
  const selectedArchived = (room && (!listedRoom || room.updatedAt > listedRoom.updatedAt) ? room : listedRoom)?.archivedAt != null;
  const documentTitle = room?.title ?? selectedRoom?.title;

  const sourceNav = useSourceNavigation({
    workspaceId, workspace, roomId, selectedArchived, archivesOpen, documentTitle,
    workspaces, setWorkspaces, rooms, setFocusedSource, source,
    recordsOpen, wide: ui.wide, setHistoryTarget,
    setSelection, setArchiveWorkspace, bumpCatalogAttempt: workspaceData.bumpCatalogAttempt,
    bumpRoomsAttempt: workspaceData.bumpRoomsAttempt, setNav: ui.setNav, setInspector: ui.setInspector,
    setMemoryOpen: ui.setMemoryOpen, setStageRequest: ui.setStageRequest, setAlert: ui.setAlert,
  });

  const notifications = useRoomNotifications(roomId, documentTitle ? `${documentTitle} · Straw` : "Straw", operatorState.readActivity, sourceNav.openRoomNotice);
  useWorkspaceActivity({
    catalogReady,
    activity: workspaceData.workspaceActivity,
    received: workspaceData.receivedActivity,
    onReconnect: () => {
      void operatorState.refresh();
      void workspaceData.refreshWorkspaceCatalog();
      workspaceData.bumpRoomsAttempt();
    },
    onOperatorStateChange: operatorState.applyChange,
    onWorkspaceRoomsChanged: (targetWorkspace, deletedRoom, action) => {
      workspaceData.onWorkspaceRoomsChanged(targetWorkspace, deletedRoom, action);
      if (action !== "deleted" || !deletedRoom) return;
      const current = targetWorkspace === workspaceId && (
        selection.roomId === deletedRoom || source?.roomId === deletedRoom ||
        searchRoomId === deletedRoom || historyTarget?.roomId === deletedRoom || roomId === deletedRoom);
      sourceNav.discardRoom(targetWorkspace, deletedRoom);
      forgetRoom(deletedRoom);
      forgetRoomDraft(deletedRoom);
      notifications.clear(deletedRoom);
      if (!current) return;
      const remaining = rooms.filter(({ id }) => id !== deletedRoom);
      sourceNav.selectRoom({ workspaceId, roomId: remaining.find(({ archivedAt }) => archivedAt == null)?.id, archived: false });
    },
    onRoomActivity: (activityRoomId, payload, next) => {
      notifications.observe(activityRoomId, payload);
      setRoomLists((current) => current?.workspaceId === payload.workspaceId && current.rooms.some(({ id }) => id === activityRoomId) ? {
        ...current, rooms: current.rooms.map((item) => item.id === activityRoomId ? mergeRoomActivity(item, next) : item),
      } : current);
    },
    onWorkspaceRemoved: (removedId) => setWorkspaces((current) => current.filter(({ id }) => id !== removedId)),
  });

  const roomActions = useRoomActions({
    roomId, room, workspaceId, archivesOpen, connection, planEventId: plan.eventId,
    refresh, reloadPlan: plan.reload, forgetRoom, clearNotification: notifications.clear,
    setRoomLists, selectRoom: sourceNav.selectRoom, setDialog: ui.setDialog, setAlert: ui.setAlert,
    bumpRoomListRevision: workspaceData.bumpRoomListRevision, bumpRoomsAttempt: workspaceData.bumpRoomsAttempt,
    deleteRoomActivity: workspaceData.deleteRoomActivity,
  });
  const workspaceActions = useWorkspaceActions({
    workspaceId, workspaces, setWorkspaces, setRemovedWorkspaces, setRoomLists, setRoles,
    selectRoom: sourceNav.selectRoom, bumpRoomsAttempt: workspaceData.bumpRoomsAttempt, setNav: ui.setNav,
  });

  const events = room?.events;
  const latestEvent = useMemo(() => events?.findLast(isRoomActivity)?.id ?? 0, [events]);
  // 只推进当前已加载房间实际收到的活动；目录游标可能领先详情，历史定位也不推进已读。
  const locatedHistory = !!source || historyTarget?.roomId === roomId;
  // Cached data can paint immediately. Wait for this room's WS catch-up before recording a return or advancing read state.
  const observed = snapshotReady && room && room.id === roomId && !room.openingHistory && !locatedHistory ? room : undefined;
  const captured = useReturnWindow(observed, operatorState.readActivity, operatorState.ready);
  const readRoomId = !deliveryOpen && operatorState.ready ? observed?.id : undefined;
  const receivedActivity = readRoomId ? latestEvent : 0;
  const markTailRead = useCallback(() => {
    if (readRoomId && receivedActivity) operatorState.markRead(readRoomId, receivedActivity);
  }, [readRoomId, receivedActivity, operatorState.markRead]);

  useEffect(() => {
    if (catalogReady && !missingWorkspace && !archivedSelectionLoading && (!workspaceId || roomListReady)) {
      storeSelection({ workspaceId, roomId, archived: selectedArchived });
      if (workspaceId && roomId && !selectedArchived) savePreference("myharness.last-room." + workspaceId, roomId);
    }
  }, [catalogReady, missingWorkspace, workspaceId, roomId, roomListReady, archivedSelectionLoading, selectedArchived]);

  const headerRoom = room ?? (selectedRoom?.id === roomId ? selectedRoom : undefined);
  const headerProject = workspace?.projects?.find(({ repoRoot }) => repoRoot === (headerRoom?.projectRoot ?? room?.projectRoot ?? workspace.repoRoot));
  const root = headerProject?.repoRoot ?? workspace?.repoRoot;
  const folder = (headerProject ?? workspace)?.defaultBranch === "";
  const checkout = useBranchCheckout(workspaceId, folder ? undefined : root);
  const running = room?.hasActiveJob || headerRoom?.status === "stopping";
  const headline = headerRoom && roomHeadline(headerRoom, roles);
  const sidebarRooms = room && !rooms.some(({ id }) => id === room.id)
    ? [room, ...rooms] : rooms.map((listed) => room?.id === listed.id && room.updatedAt >= listed.updatedAt ? room : listed);
  const activeSidebarRooms = sidebarRooms.filter(({ archivedAt }) => archivedAt == null);
  const loadError = catalogError || roomsError || roomError;
  const connecting = roomId ? connection : catalogReady ? "online" : "connecting";
  const connectionText = { online: "本地已连接", connecting: "连接中", reconnecting: "重连中" }[connecting];
  const displayControls = room && <DisplayControls chatDisplay={ui.chatDisplay} collapseAll={ui.collapseAll}
    onChange={ui.changeChatDisplay} onToggleCollapse={ui.toggleCollapseAll} />;
  const quoteReply = useCallback<ComposerHandle["quoteReply"]>((quote, explainWith) => {
    composer.current?.quoteReply(quote, explainWith);
  }, []);
  const openRoleModel = (roleId: string) => ui.setDialog({ kind: "override", roleId });

  function openTeam() {
    ui.setDialog({ kind: "team", room: room ?? selectedRoom });
  }

  function openRemovedWorkspaces() {
    void workspaceActions.loadRemovedWorkspaces().then(() => ui.setDialog({ kind: "removedWorkspaces" }))
      .catch((error: unknown) => ui.setAlert({ tone: "error", text: errorText(error) }));
  }

  function openDirectoryFromStage(id: string, worktreeId?: string) {
    void workspaceActions.openDirectory(id, worktreeId).catch((error: unknown) => ui.setAlert({ tone: "error", text: errorText(error) }));
  }

  function toggleNav() {
    if (!ui.nav) ui.setInspector(false);
    ui.setNav(!ui.nav);
  }

  function toggleInspector() {
    ui.setNav(false);
    ui.setInspector(!ui.inspector);
  }

  function locateEvent(id: number) {
    if (room) sourceNav.locateEvent(room.id, id);
  }

  function isCurrentDelivery(target: typeof deliveryTarget) {
    const current = deliveryTargetRef.current;
    return !!target && current?.workspaceId === target.workspaceId && current.roomId === target.roomId &&
      current.routeKey === target.routeKey && activeRoom.current.workspaceId === target.workspaceId &&
      activeRoom.current.roomId === target.roomId;
  }

  function runDelivery(action: () => void) {
    if (!isCurrentDelivery(deliveryTarget)) return;
    action();
  }

  const navigation = {
    workspaces, workspaceId, roomId, roles, theme: ui.theme,
    onWorkspaceChange(id: string) {
      if (id !== workspaceId) sourceNav.selectRoom({ workspaceId: id, roomId: readPreference("myharness.last-room." + id) ?? undefined });
    },
    onDeleteWorkspace: (target: Workspace) => ui.setDialog({ kind: "deleteWorkspace", workspace: target }),
    onOpenRemovedWorkspaces: openRemovedWorkspaces,
    onRoomChange(id: string) { sourceNav.selectRoom({ workspaceId, roomId: id }); ui.setNav(false); },
    onThemeChange: ui.changeTheme,
    onReading: () => ui.setDialog({ kind: "reading" }),
    onConfigureTeam: openTeam,
    onOpenProfile: () => ui.setProfileOpen(true),
    onManageRoles: () => ui.setDialog({ kind: "roles" }),
  };
  const panelChrome = <>
    <RoomPanelStatus sourceReturn={sourceNav.sourceReturn} workspaceId={workspaceId} source={source}
      onReturnFromSource={sourceNav.returnFromSource} loadError={loadError}
      onRetryLoad={() => {
        if (catalogError) workspaceData.bumpCatalogAttempt();
        else if (roomsError) workspaceData.bumpRoomsAttempt();
        else refresh();
      }} alert={ui.alert} notifications={notifications} busy={roomActions.busy} onDismissAlert={() => ui.setAlert(undefined)} />
    {captured && room && <ReturnSummary room={room} captured={captured} onLocateEvent={locateEvent} onProgress={ui.openPlan} />}
  </>;

  return <>
    <div data-chat-right={ui.chatRight && !!room || undefined}
      className={"workspace-shell" + (ui.sidebarCollapsed ? " sidebar-collapsed" : "") + (ui.inspector && room ? " inspector-open" : "") + (ui.nav ? " nav-open" : "")}>
      <Sidebar {...navigation} rooms={sidebarRooms} archivesOpen={archivesOpen} readActivity={operatorState.readActivity} profile={ui.profile}
        onAddWorkspace={() => ui.setDialog({ kind: "workspace" })}
        onWorkspaceSettings={(workspace) => ui.setDialog({ kind: "workspaceSettings", workspace })}
        onAddRoom={() => ui.setDialog({ kind: "room" })}
        onRenameRoom={(target) => ui.setDialog({ kind: "renameRoom", room: target })}
        onDeleteRoom={(target) => ui.setDialog({ kind: "deleteRoom", room: target })}
        onArchiveRoom={(target) => { void roomActions.archiveRoom(target); }}
        onToggleArchives={sourceNav.toggleArchives}
        onSearchResult={sourceNav.openRoomSearchResult}
        onInstructions={() => ui.setInstructionsOpen(true)}
        onCollapseSidebar={ui.toggleSidebar} />
      <AppHeader
        workspace={{ value: workspace, room: headerRoom, project: headerProject, root, checkout, archived: selectedArchived }}
        room={{ detail: room, running, stopPending: roomActions.stoppingRoom, plan, headline, connecting, connectionText }}
        layout={{ sidebarCollapsed: ui.sidebarCollapsed, nav: ui.nav, inspector: ui.inspector, terminalOpen: ui.terminalOpen, wide: ui.wide }}
        view={{ delivery: deliveryOpen, onConversation: () => { if (deliveryOpen) closeDelivery("return"); }, onOpenDelivery: openDelivery }}
        controls={{ notifications, displayControls, onToggleNav: toggleNav, onToggleSidebar: ui.toggleSidebar, onOpenPlan: ui.openPlan,
          onOpenMemory: () => ui.setMemoryOpen(true), onStop: roomActions.stop, onOpenTeam: openTeam,
          onOpenPalette: () => ui.setPaletteOpen(true), onToggleTerminal: ui.toggleTerminal, onToggleInspector: toggleInspector }} />

      {room ? <RoomWorkbench
        room={room} workspace={workspace} selectedArchived={selectedArchived} recordsOpen={recordsOpen}
        onRecordsVisible={setRecordsOpen} panelChrome={panelChrome}
        timeline={{
          roles, display: ui.chatDisplay, operator: ui.profile, focusedSource: source, historyTarget,
          onTailRead: markTailRead, onLatest: () => { setHistoryTarget(undefined); setFocusedSource(undefined); },
          onOpenSource: sourceNav.openMemoryBadge, onCancelQueued: roomActions.cancelQueued, onRecords: ui.openRecords,
          toolbar: ui.wide ? <ConversationDock right={ui.chatRight} move={ui.moveConversation} /> : displayControls,
          appearance: <button type="button" className="icon-button" aria-label="字体与阅读" title="字体与阅读"
            onClick={() => ui.setDialog({ kind: "reading" })}><Type size={16} /></button>,
          stoppingTurnIds: roomActions.stoppingTurns, onStopTurn: roomActions.stopTurn, busy: roomActions.busy,
          onLoadHistory: loadHistory, onDecide: room.taskState.processCheck ? undefined : roomActions.decide,
          onOpenStage: ui.openTimelineStage, collapseAllSignal: ui.collapseAll, proposalId: plan.eventId,
          onShowPlan: ui.openPlan, onTaskDiff: ui.openTaskDiff, onOpenDelivery: openDelivery, onSend: roomActions.send, onQuote: quoteReply,
        }}
        inspector={{
          open: ui.inspector, chatRight: ui.chatRight, collapsedSidebar: ui.sidebarCollapsed, connection,
          terminalOpen: ui.terminalOpen, terminalUpdate, plan, onEndTask: roomActions.openEndTask,
          onSend: roomActions.send, onResume: () => roomActions.resume({ target: "organization" }),
          notices: <Notices room={room} roles={roles} onEndTask={roomActions.openEndTask} busy={roomActions.busy}
            onResume={roomActions.resume} onAsk={() => { if (!ui.wide) ui.setInspector(false); composer.current?.focus(); }}
            onModel={openRoleModel} onTeam={openTeam} onDismiss={roomActions.dismissNotice}
            onRecheck={() => { void roomActions.roomAction("/recheck-processes", {}).catch(() => {}); }}
            onDetach={(acknowledgement) => ui.setDialog({ kind: "detachProcesses", roomId: room.id, title: room.title, acknowledgement })} />,
          onDiffVisible: ui.setDiffVisible, onLocateEvent: locateEvent, onClose: () => ui.setInspector(false),
          onCloseTerminal: () => ui.setTerminalOpen(false), onRevert: roomActions.revert,
          onOpenSource: (hit) => sourceNav.openMemoryBadge(hit, true), workspaces,
          onOpenMemory: () => ui.setMemoryOpen(true), onModel: openRoleModel, stageRequest: ui.stageRequest,
          onRestored: refresh, onOpenDelivery: () => ui.setDialog({ kind: "delivery", room }),
          onOpenDirectory: openDirectoryFromStage,
          onOpenWorktrees: (target) => ui.setDialog({ kind: "worktrees", workspace: target }),
          onResetTask: (id) => { void roomActions.resetTask(id); },
        }}
        composer={{ ref: composer, plan, onSend: roomActions.send, onShowPlan: ui.openPlan,
          showPlanLink: !ui.inspector, onModel: openRoleModel, busy: roomActions.busy,
          onRestore: () => { void roomActions.archiveRoom(room, false); } }} />
        : <main className="room-panel">
          {panelChrome}
          <WorkspaceEmpty roomId={roomId} missingWorkspace={missingWorkspace} workspace={workspace} workspaces={workspaces}
            onOpenWorkspace={(id) => sourceNav.selectRoom({ workspaceId: id })}
            onLoadRemovedWorkspaces={openRemovedWorkspaces} onCreate={(kind) => ui.setDialog({ kind })} />
        </main>}

      <Suspense fallback={null}>
        {ui.paletteOpen && <CommandPalette {...navigation} rooms={activeSidebarRooms} showGit={!folder}
          inspector={ui.inspector && !!room} sidebarCollapsed={ui.sidebarCollapsed}
          onClose={() => ui.setPaletteOpen(false)} onNewRoom={() => ui.setDialog({ kind: "room" })}
          onToggleInspector={() => { if (roomId) ui.setInspector(!ui.inspector); }}
          onToggleSidebar={ui.toggleSidebar} onFocusComposer={() => composer.current?.focus()}
          onOpenMemory={() => ui.setMemoryOpen(true)} onDiffSource={(sourceKind) => ui.openStage({ source: sourceKind })}
          onOverrideRole={openRoleModel} />}
        {ui.memoryOpen && workspace && <MemorySearch key={`${workspace.id}:${roomId ?? ""}`} workspace={workspace} rooms={sidebarRooms} roomId={roomId}
          onClose={() => ui.setMemoryOpen(false)} onOpen={sourceNav.openMemorySource} />}
        {ui.instructionsOpen && <OperatorInstructionsEditor onClose={() => ui.setInstructionsOpen(false)} />}
        {ui.profileOpen && <ProfileDialog profile={ui.profile} onClose={() => ui.setProfileOpen(false)}
          onSave={(next) => { ui.setProfile(saveOperatorProfile(next)); ui.setProfileOpen(false); }} />}
        {ui.dialog && <Dialogs dialog={ui.dialog} roles={roles} presets={presets} workspaces={workspaces} workspace={workspace} room={room}
          onClose={() => ui.setDialog(undefined)} operatorStateReady={operatorState.ready} defaultTeam={operatorState.defaultTeam}
          teamRevision={operatorState.teamRevision} onSaveDefaultTeam={operatorState.saveDefaultTeam}
          onRegisterWorkspace={workspaceActions.registerWorkspace} onCreateRoom={workspaceActions.createRoom}
          onSaveRole={workspaceActions.saveRole} onOverrideRole={roomActions.overrideRole} onResetRoleSession={roomActions.resetRoleSession}
          onRenameRoom={roomActions.renameRoom} onDeleteRoom={roomActions.deleteRoom} onDeleteRole={workspaceActions.deleteRole}
          onDetachProcesses={async (id, acknowledgement) => {
            await api(roomPath(id) + "/acknowledge-processes", { body: acknowledgement });
            if (roomActions.isRoomVisible(id)) refresh();
          }}
          onSaveTeam={roomActions.saveTeam} onSaveWorkspace={workspaceActions.saveWorkspaceSettings} onOpenDirectory={workspaceActions.openDirectory}
          onWorktreeRemoved={() => { refresh(); workspaceData.bumpRoomsAttempt(); }}
          onManageWorktrees={(target) => ui.setDialog({ kind: "worktrees", workspace: target })}
          onConfirmDelivery={roomActions.confirmDelivery} onEndTask={roomActions.endTask}
          onRequestDeleteRole={(roleId) => ui.setDialog({ kind: "deleteRole", roleId })}
          onHistoryArchived={() => { workspaceData.bumpRoomsAttempt(); refresh(); }}
          onDeleteWorkspace={workspaceActions.removeWorkspace} onRestoreWorkspace={workspaceActions.restoreWorkspace}
          onLoadRemovedWorkspaces={workspaceActions.loadRemovedWorkspaces} removedWorkspaces={removedWorkspaces} />}
      </Suspense>
    </div>
    {deliveryOpen && room && <DeliveryHost key={`${workspaceId ?? ""}:${room.id}`} room={room} roles={roles}
      archived={selectedArchived} busy={roomActions.busy} connected={connection === "online" && snapshotReady}
      stopPending={roomActions.stoppingRoom} error={ui.alert?.tone === "error" && ui.alert.roomId === room.id ? ui.alert.text : undefined}
      onBack={() => runDelivery(() => closeDelivery("return"))}
      onChat={() => runDelivery(() => closeDelivery("composer"))}
      onProgress={() => runDelivery(() => { closeDelivery(); ui.openPlan(); })}
      onDiff={() => runDelivery(() => { closeDelivery(); ui.openTaskDiff(); })}
      onLocateEvent={(id) => runDelivery(() => { closeDelivery(); locateEvent(id); })}
      onStop={() => runDelivery(roomActions.stop)}
      onSend={(draft) => {
        const target = deliveryTarget;
        if (!isCurrentDelivery(target)) return Promise.reject(new Error("会话已切换，请回到原会话重试。"));
        return roomActions.send(draft);
      }} />}
  </>;
}
