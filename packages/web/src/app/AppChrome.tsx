import { ArrowLeftRight, ChevronRight, ChevronsDownUp, ChevronsUpDown, Command, Ellipsis, Folder, GitBranch, GripVertical, Menu, Network, PanelLeftOpen, PanelRight, Search, Square, Terminal } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { RoomNotificationButtons, useRoomNotifications } from "./RoomNotifications.js";
import { chatDisplays } from "./app-model.js";
import type { ChatDisplay, CollapseAllSignal } from "../chat/timeline-types.js";
import { roomHeadline, type RoomDetail, type RoomSummary, type Workspace } from "../shared/types.js";
import type { ProposalView } from "../shared/use-proposal.js";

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
  return <div className="mh-header-menu-wrap" ref={wrap}>
    <button type="button" className="icon-button" aria-label="更多房间操作" aria-haspopup="menu" aria-expanded={open}
      title="更多房间操作" onClick={() => setOpen(!open)}><Ellipsis size={18} aria-hidden="true" /></button>
    {open && <div className="mh-header-menu" role="menu">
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

export function ConversationDock({ right, move }: { right: boolean; move(): void }) {
  const gesture = useRef<{ start: number; moved: boolean; over: boolean } | null>(null);
  const [hint, setHint] = useState<"dragging" | "over">();
  const title = right ? "将对话移回中间" : "将对话移到右侧";
  return <button className="mh-chat-dock" type="button" aria-label={title} title={title + " · 可拖动或点击"}
    data-drag={hint} onPointerDown={(event) => {
      if (!event.isPrimary || event.button !== 0) return;
      gesture.current = { start: event.clientX, moved: false, over: false };
      event.currentTarget.setPointerCapture(event.pointerId);
    }} onPointerMove={(event) => {
      const drag = gesture.current;
      if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId) || !drag.moved && Math.abs(event.clientX - drag.start) < 6) return;
      drag.moved = true;
      const stage = event.currentTarget.closest(".workspace-shell")!.querySelector(".mh-inspector");
      const bounds = stage?.getBoundingClientRect();
      drag.over = bounds ? event.clientX >= bounds.left && event.clientX <= bounds.right && event.clientY >= bounds.top &&
        event.clientY <= bounds.bottom : event.clientX > window.innerWidth * .7;
      setHint(drag.over ? "over" : "dragging");
    }} onPointerUp={(event) => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      setHint(undefined);
      if (gesture.current?.over) move();
    }} onLostPointerCapture={() => setHint(undefined)}
    onPointerCancel={() => { gesture.current = null; setHint(undefined); }}
    onKeyDown={(event) => {
      if (event.key === (right ? "ArrowLeft" : "ArrowRight")) { event.preventDefault(); move(); }
    }} onClick={(event) => {
      if (!event.detail || !gesture.current?.moved) move();
      gesture.current = null;
    }}>
    <GripVertical size={16} aria-hidden="true" />
    <span>对话</span><ArrowLeftRight size={14} aria-hidden="true" />
  </button>;
}

export function DisplayControls({ chatDisplay, collapseAll, onChange, onToggleCollapse }: {
  chatDisplay: ChatDisplay; collapseAll: CollapseAllSignal; onChange(value: ChatDisplay): void; onToggleCollapse(): void;
}) {
  return <>
    <div className="mh-display-switch" role="group" aria-label="消息展示模式">
      {chatDisplays.map(({ id, label, title }) => <button key={id} type="button" aria-pressed={chatDisplay === id}
        title={title} onClick={() => onChange(id)}>{label}</button>)}
    </div>
    <button type="button" className="mh-collapse-all" aria-pressed={collapseAll.collapsed}
      aria-label={collapseAll.collapsed ? "展开全部 Agent 对话" : "收起全部 Agent 对话"}
      title="一键收起/展开全部 Agent 对话" onClick={onToggleCollapse}>
      {collapseAll.collapsed ? <ChevronsUpDown size={15} aria-hidden="true" /> : <ChevronsDownUp size={15} aria-hidden="true" />}
    </button>
  </>;
}

interface AppHeaderProps {
  workspace: {
    value?: Workspace;
    room?: RoomSummary;
    project?: NonNullable<Workspace["projects"]>[number];
    root?: string;
    checkout?: { root: string; branch: string };
    archived: boolean;
  };
  room: {
    detail?: RoomDetail;
    running: boolean;
    stopPending: boolean;
    plan: ProposalView;
    headline?: ReturnType<typeof roomHeadline>;
    connecting: "online" | "connecting" | "reconnecting";
    connectionText: string;
  };
  layout: {
    sidebarCollapsed: boolean;
    nav: boolean;
    inspector: boolean;
    terminalOpen: boolean;
    wide: boolean;
  };
  view: {
    delivery: boolean;
    onConversation(): void;
    onOpenDelivery(): void;
  };
  controls: {
    notifications: ReturnType<typeof useRoomNotifications>;
    displayControls?: ReactNode;
    onToggleNav(): void;
    onToggleSidebar(): void;
    onOpenPlan(): void;
    onOpenMemory(): void;
    onStop(): void;
    onOpenTeam(): void;
    onOpenPalette(): void;
    onToggleTerminal(): void;
    onToggleInspector(): void;
  };
}

export function AppHeader({ workspace, room, layout, view, controls }: AppHeaderProps) {
  const { value: workspaceValue, room: headerRoom, project: headerProject, root, checkout, archived: selectedArchived } = workspace;
  const { detail: roomDetail, running, stopPending, plan, headline, connecting, connectionText } = room;
  const { sidebarCollapsed, nav, inspector, terminalOpen, wide } = layout;
  const { delivery, onConversation, onOpenDelivery } = view;
  const { notifications, displayControls, onToggleNav, onToggleSidebar, onOpenPlan, onOpenMemory, onStop,
    onOpenTeam, onOpenPalette, onToggleTerminal, onToggleInspector } = controls;
  const projectName = workspaceValue ? headerProject?.name ?? workspaceValue.name : "";
  const projectPrefix = (workspaceValue?.projects?.length ?? 0) > 1 ? projectName + " · " : "";
  const folder = (headerProject ?? workspaceValue)?.defaultBranch === "";
  const branch = checkout && checkout.root === root ? checkout.branch : headerProject?.defaultBranch ?? workspaceValue?.defaultBranch;
  return <header className="room-header">
    <button type="button" className="icon-button nav-toggle" aria-label="切换工作区导航" aria-expanded={nav}
      onClick={onToggleNav}><Menu size={20} /></button>
    {sidebarCollapsed && <button type="button" className="icon-button sidebar-toggle" aria-label="展开侧栏"
      title="展开侧栏 (⌘\)" onClick={onToggleSidebar}>
      <PanelLeftOpen size={18} />
    </button>}
    <div className="room-heading">
      {workspaceValue && <span className="room-path" title={`${headerProject?.repoRoot ?? workspaceValue.repoRoot} · ${headerProject?.name ?? workspaceValue.name}`}>
        {sidebarCollapsed ? workspaceValue.name : folder ? <>
          <Folder size={13} aria-hidden="true" /><span>{projectName}</span>
        </> : <>
          <GitBranch size={13} aria-hidden="true" />
          <code aria-label={`项目 ${projectName}`}>{projectPrefix}{branch}</code>
        </>}
      </span>}
      {workspaceValue && headerRoom && <ChevronRight size={11} aria-hidden="true" />}
      <h1 title={headerRoom?.title}>{headerRoom?.title ?? "工作台"}</h1>
      {selectedArchived && <span className="room-path">已归档</span>}
    </div>
    <div className="header-controls">
      {roomDetail && !folder && <div className="mh-mode-switch mh-room-mode" role="group" aria-label="工作台视图">
        <button type="button" aria-pressed={!delivery} onClick={onConversation}>对话</button>
        <button type="button" aria-pressed={delivery} aria-label="打开交付验收" onClick={onOpenDelivery}>交付</button>
      </div>}
      <span className="connection" data-connected={connecting === "online"} role="status" title={connectionText}><i /><span>{connectionText}</span></span>
      {headline && <button className="status-badge" type="button" aria-label="查看房间状态" title="查看进展和待处理事项" onClick={onOpenPlan} data-status={headline.status}>
        <i className="status-dot" /><span role="status" aria-label="房间状态" data-status={headline.status}>{headline.label}</span>
        {!!roomDetail?.queue?.length && <small>排队 {roomDetail.queue.length}</small>}</button>}
      {!inspector && plan.eventId && <button type="button" className="button secondary mh-header-plan" onClick={onOpenPlan}
        aria-label={plan.proposal ? `核对方案 #${plan.proposal.seq} 和执行目标` : "查看当前方案"}>查看方案</button>}
      {workspaceValue && <button className="icon-button mh-memory-toggle" type="button" onClick={onOpenMemory}
        aria-label="搜索项目记忆" title="搜索项目记忆 (⌘K 可打开命令面板)"><Search size={17} aria-hidden="true" /></button>}
      {running && <button className="button stop-button" type="button" aria-label="全部停止" title="全部停止" onClick={onStop} disabled={stopPending || headerRoom?.status === "stopping"}>
        <Square size={12} fill="currentColor" /><span>全部停止</span>
      </button>}
      {wide && displayControls}
      {roomDetail ? <HeaderMenu onTeam={onOpenTeam} onPalette={onOpenPalette} notifications={notifications} />
        : <RoomNotificationButtons controls={notifications} />}
      {roomDetail && <button className="icon-button" type="button" aria-label={terminalOpen ? "收起终端" : "打开终端"}
        title="终端（⌘J / Ctrl+J）" aria-expanded={terminalOpen} onClick={onToggleTerminal}>
        <Terminal size={17} aria-hidden="true" />
      </button>}
      {roomDetail && <button className="icon-button" type="button" onClick={onToggleInspector}
        aria-label={inspector ? "隐藏工作舞台" : "打开工作舞台"} aria-expanded={inspector} title="工作舞台 (⌘I)"><PanelRight size={18} /></button>}
    </div>
  </header>;
}
