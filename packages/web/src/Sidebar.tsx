import {
  Archive, ArchiveRestore, Check, ChevronDown, Ellipsis, FolderGit2, GitBranch, Network, Palette, PanelLeftClose, Pencil, Plus, Search, Settings2,
  SlidersHorizontal, SquarePen, Trash2, type LucideIcon,
} from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { InboxGroup, RoleProfile } from "@myharness/shared";
import { RoleAvatar } from "./Avatar.js";
import { RoomSearch, type SearchSelection } from "./RoomSearch.js";
import { type OperatorProfile } from "./preferences.js";
import { themes, type Theme } from "./themes.js";
import { roomHeadline, type RoomSummary, type Workspace } from "./types.js";
import "./navigation.css";

interface SidebarProps {
  workspaces: Workspace[];
  roles: RoleProfile[];
  rooms: RoomSummary[];
  readActivity?: Readonly<Record<string, number>>;
  theme: Theme;
  profile: OperatorProfile;
  workspaceId?: string;
  roomId?: string;
  archivesOpen: boolean;
  onWorkspaceChange(id: string): void;
  onRoomChange(id: string): void;
  onAddWorkspace(): void;
  onWorkspaceSettings(workspace: Workspace): void;
  onAddRoom(): void;
  onConfigureTeam(): void;
  onManageRoles(): void;
  onRenameRoom(room: RoomSummary): void;
  onDeleteRoom(room: RoomSummary): void;
  onArchiveRoom(room: RoomSummary): void;
  onToggleArchives(): void;
  onSearchResult(hit: SearchSelection): void;
  onOpenProfile(): void;
  onInstructions(): void;
  onThemeChange(theme: Theme): void;
  onCollapseSidebar?(): void;
}

const inboxGroups: ReadonlyArray<{ id: InboxGroup; label: string }> = [
  { id: "decision", label: "待我拍板" },
  { id: "running", label: "执行中" },
  { id: "merge", label: "待合入" },
  { id: "idle", label: "空闲" },
];
const archiveGroup = { id: "archived", label: "已归档" } as const;

type OpenMenu = { anchor: HTMLButtonElement; kind: "workspace" | "theme" } |
  { anchor: HTMLButtonElement; kind: "room"; roomId: string };

interface MenuItem {
  key: string;
  label: string;
  detail?: string;
  Icon?: LucideIcon;
  swatch?: string;
  selected?: boolean;
  danger?: boolean;
  run(): void;
}

function NavigationMenu({ menu, label, items, onDismiss }: { menu: OpenMenu; label: string; items: MenuItem[]; onDismiss(): void }) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = ref.current!;
    const place = () => {
      const rect = menu.anchor.getBoundingClientRect();
      const width = Math.min(menu.kind === "workspace" ? Math.max(194, rect.width) : 174, window.innerWidth - 16);
      const left = menu.kind === "room" ? rect.right - width : rect.left;
      element.style.width = width + "px";
      element.style.left = Math.max(8, Math.min(left, window.innerWidth - width - 8)) + "px";
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const up = element.scrollHeight > below && above > below;
      element.style.maxHeight = Math.max(50, up ? above : below) + "px";
      element.style.top = (up ? Math.max(8, rect.top - 5 - element.offsetHeight) : rect.bottom + 5) + "px";
    };
    place();
    (element.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? element.querySelector("button"))?.focus();
    const outside = ({ target }: PointerEvent) => {
      if (target instanceof Node && !element.contains(target) && !menu.anchor.contains(target)) onDismiss();
    };
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    document.addEventListener("pointerdown", outside);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      document.removeEventListener("pointerdown", outside);
    };
  }, [menu, onDismiss]);

  function dismiss() {
    menu.anchor.focus();
    onDismiss();
  }

  function keys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); }
      dismiss();
      return;
    }
    const entries = [...event.currentTarget.querySelectorAll("button")];
    const index = entries.findIndex((item) => item === document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
      : event.key === "ArrowDown" ? (index + 1) % entries.length
      : event.key === "ArrowUp" ? (index + entries.length - 1) % entries.length : undefined;
    if (next !== undefined) {
      event.preventDefault();
      entries[next]?.focus();
    }
  }

  return createPortal(
    <div ref={ref} className="harness-navigation-menu" role="menu" aria-label={label} onKeyDown={keys}>
      {items.map(({ key, label, detail, Icon, swatch, selected, danger, run }) => (
        <button key={key} type="button" tabIndex={-1} role={selected === undefined ? "menuitem" : "menuitemradio"}
          aria-checked={selected} className="harness-navigation-item" data-danger={danger || undefined}
          onClick={() => { dismiss(); run(); }}>
          {Icon && <Icon size={15} aria-hidden="true" />}
          {swatch && <i className="harness-theme-swatch" style={{ background: swatch }} aria-hidden="true" />}
          <span><strong>{label}</strong>{detail && <small>{detail}</small>}</span>
          {selected && <Check className="harness-menu-check" size={14} aria-hidden="true" />}
        </button>
      ))}
    </div>,
    document.body,
  );
}

function StrataMark() {
  return <svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true">
    <path d="M10 2.4 17 6.1 10 9.8 3 6.1 10 2.4Z" fill="currentColor" />
    <path d="m3 9.4 7 3.7 7-3.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" opacity=".68" />
    <path d="m3 12.8 7 3.7 7-3.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" opacity=".4" />
  </svg>;
}

export function Sidebar({
  workspaces, roles, rooms, readActivity, theme, profile, workspaceId, roomId, archivesOpen,
  onWorkspaceChange, onRoomChange, onAddWorkspace, onWorkspaceSettings, onAddRoom, onManageRoles, onRenameRoom, onDeleteRoom,
  onArchiveRoom, onToggleArchives, onSearchResult, onConfigureTeam, onOpenProfile, onInstructions, onThemeChange, onCollapseSidebar,
}: SidebarProps) {
  const [menu, setMenu] = useState<OpenMenu>();
  const [searchWorkspace, setSearchWorkspace] = useState<string>();
  const searchButton = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback(() => setMenu(undefined), []);
  const workspace = workspaces.find(({ id }) => id === workspaceId);
  const searchOpen = !!workspaceId && searchWorkspace === workspaceId;
  const menuRoom = menu?.kind === "room" ? rooms.find(({ id }) => id === menu.roomId) : undefined;
  const themeName = themes.find(({ id }) => id === theme)?.label;
  const grouped: Record<InboxGroup | "archived", RoomSummary[]> = { decision: [], running: [], merge: [], idle: [], archived: [] };
  for (const item of rooms) grouped[item.archivedAt != null ? "archived" : item.displayState?.inboxGroup ?? item.taskState.inboxGroup ?? "idle"].push(item);

  function toggle(next: OpenMenu) {
    setMenu((current) => current?.anchor === next.anchor ? undefined : next);
  }

  const items: MenuItem[] = menu?.kind === "workspace" ? [
    ...workspaces.map((item) => ({ key: item.id, label: item.name, detail: item.defaultBranch, Icon: FolderGit2,
      selected: item.id === workspaceId, run: () => onWorkspaceChange(item.id) })),
    ...(workspace ? [{ key: "workspace-settings", label: "工作区设置", Icon: Settings2, run: () => onWorkspaceSettings(workspace) }] : []),
    { key: "add-workspace", label: "添加工作区", Icon: Plus, run: onAddWorkspace },
  ] : menu?.kind === "theme" ? themes.map((item) => ({ key: item.id, label: item.label, swatch: item.swatch,
    selected: item.id === theme, run: () => onThemeChange(item.id) })) : menuRoom ? [
    { key: "rename", label: "重命名", Icon: Pencil, run: () => onRenameRoom(menuRoom) },
    { key: "archive", label: menuRoom.archivedAt != null ? "恢复房间" : "归档房间",
      Icon: menuRoom.archivedAt != null ? ArchiveRestore : Archive, run: () => onArchiveRoom(menuRoom) },
    { key: "delete", label: "删除房间", Icon: Trash2, danger: true, run: () => onDeleteRoom(menuRoom) },
  ] : [];

  return (
    <aside className="harness-sidebar" aria-label="工作区与房间导航">
      <div className="harness-brand">
        <span className="harness-brand-identity">
          <span className="harness-brand-mark" aria-hidden="true"><StrataMark /></span>
          <span className="harness-brand-name">Strata</span>
        </span>
        {onCollapseSidebar && <button type="button" className="icon-button harness-brand-collapse"
          aria-label="收起侧栏" title="收起侧栏 (⌘\)" onClick={onCollapseSidebar}>
          <PanelLeftClose size={16} aria-hidden="true" />
        </button>}
      </div>

      <div className="harness-workspaces">
        <button className="harness-workspace-picker" type="button" aria-label="选择工作区" aria-haspopup="menu" aria-expanded={menu?.kind === "workspace"}
          onClick={(event) => toggle({ kind: "workspace", anchor: event.currentTarget })}>
          <span className="harness-workspace-symbol"><FolderGit2 size={15} aria-hidden="true" /></span>
          <span className="harness-workspace-copy">
            <strong>{workspace?.name ?? "选择工作区"}</strong>
            {workspace && <small title={workspace.repoRoot}><GitBranch size={11} aria-hidden="true" /> {workspace.defaultBranch}</small>}
          </span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </div>

      <section className="harness-rooms" aria-labelledby="room-section-title">
        <header className="harness-nav-heading">
          <h2 id="room-section-title">会话</h2>
          <div className="harness-nav-actions">
            <button ref={searchButton} className="icon-button harness-nav-icon" type="button" aria-label="搜索房间与消息" title="搜索房间与消息"
              aria-expanded={searchOpen} onClick={() => setSearchWorkspace(searchOpen ? undefined : workspaceId)} disabled={!workspaceId}>
              <Search size={15} aria-hidden="true" />
            </button>
            <button className="icon-button harness-nav-icon" type="button" aria-label="查看归档房间" title="查看归档房间"
              aria-pressed={!!archivesOpen} onClick={() => { setSearchWorkspace(undefined); onToggleArchives(); }} disabled={!workspaceId}>
              <Archive size={15} aria-hidden="true" />
            </button>
            <button className="icon-button harness-nav-icon" type="button" aria-label="新建房间" title="新建房间" onClick={onAddRoom} disabled={!workspaceId}>
              <Plus size={16} aria-hidden="true" />
            </button>
          </div>
        </header>
        {searchOpen ? <RoomSearch key={workspaceId} workspaceId={workspaceId} currentRoomId={roomId}
          onClose={() => { setSearchWorkspace(undefined); searchButton.current?.focus(); }} onSelect={(hit) => {
          setSearchWorkspace(undefined);
          onSearchResult(hit);
        }} /> : <div className="harness-inbox">
          {(archivesOpen ? [...inboxGroups, archiveGroup] : inboxGroups).map(({ id, label }) => {
            const entries = grouped[id];
            if (id === "archived" && !entries.length) return <p key={id} className="harness-sidebar-empty">暂无归档房间。</p>;
            if (!entries.length) return null;
            return <section key={id} className="harness-inbox-group" data-group={id} aria-labelledby={`inbox-${id}`}>
              <h3 id={`inbox-${id}`}>{label}<span className="harness-section-count">{entries.length}</span></h3>
              <ul className="harness-room-list">
                {entries.map((item) => {
                  const selected = item.id === roomId;
                  const unread = !selected && readActivity !== undefined && (item.lastActivityId ?? 0) > (readActivity[item.id] ?? 0);
                  const { label: status } = roomHeadline(item, roles);
                  return <li key={item.id} className="harness-room-row" data-selected={selected || undefined}>
                    <button className="harness-room-link" type="button" aria-current={selected ? "page" : undefined}
                      aria-label={`${item.title}，${status}${unread ? "，有未读消息" : ""}`} title={`${item.title} · ${status}`}
                      onClick={() => onRoomChange(item.id)}>
                      <span className="harness-room-indicator" aria-hidden="true">
                        {id === "merge" ? <Check size={13} strokeWidth={2.5} /> : id === "archived" ? <Archive size={13} /> : <i />}
                      </span>
                      <strong>{item.title}</strong>
                      {unread && <i className="harness-room-unread" aria-hidden="true" />}
                    </button>
                    <button className="icon-button harness-room-menu" type="button" aria-label={`房间操作 ${item.title}`} aria-haspopup="menu"
                      aria-expanded={menu?.kind === "room" && menu.roomId === item.id}
                      onClick={(event) => toggle({ kind: "room", roomId: item.id, anchor: event.currentTarget })}>
                      <Ellipsis size={16} aria-hidden="true" />
                    </button>
                  </li>;
                })}
              </ul>
            </section>;
          })}
          {!inboxGroups.some(({ id }) => grouped[id].length) && !archivesOpen && <p className="harness-sidebar-empty">
            {workspaceId ? "暂无会话。点击 + 新建房间。" : "添加本地 Git 仓库后即可新建房间。"}
          </p>}
        </div>}
      </section>

      <div className="harness-sidebar-footer">
        <button className="harness-role-button" type="button" aria-label="个人指令" onClick={onInstructions}>
          <SquarePen size={15} aria-hidden="true" /> 个人指令
        </button>
        <div className="harness-footer-actions">
          <button className="harness-role-button" type="button" onClick={onConfigureTeam}>
            <Network size={15} aria-hidden="true" /> 团队配置
          </button>
          <button className="harness-role-button" type="button" onClick={onManageRoles}>
            <SlidersHorizontal size={15} aria-hidden="true" /> 角色管理
          </button>
        </div>
        <div className="harness-account">
          <button className="harness-profile-button" type="button" onClick={onOpenProfile} aria-label="个人资料" title="个人资料">
            <RoleAvatar role={{ handle: "operator", displayName: profile.name, avatar: profile.avatar }} size="sm" />
            <strong>{profile.name}</strong>
          </button>
          <button className="harness-role-button harness-theme-button" type="button" aria-label="外观主题" aria-haspopup="menu"
            aria-expanded={menu?.kind === "theme"} onClick={(event) => toggle({ kind: "theme", anchor: event.currentTarget })}>
            <Palette size={16} aria-hidden="true" /> <span>{themeName}</span> <ChevronDown size={12} aria-hidden="true" />
          </button>
        </div>
      </div>
      {menu && !!items.length && <NavigationMenu menu={menu} items={items}
        label={menu.kind === "workspace" ? "工作区选择" : menu.kind === "theme" ? "外观主题" : "房间操作"} onDismiss={closeMenu} />}
    </aside>
  );
}
