import {
  Check, ChevronDown, Ellipsis, FolderGit2, GitBranch, Layers3, MessageSquare, Palette, Pencil, Plus, Settings2,
  SlidersHorizontal, Trash2, type LucideIcon,
} from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { RoleProfile, RoomStatus } from "@myharness/shared";
import { RoleAvatar, roleTone } from "./Avatar.js";
import { themes, type Theme } from "./themes.js";
import { statusLabels, type RoomSummary, type Workspace } from "./types.js";
import "./navigation.css";

interface SidebarProps {
  workspaces: Workspace[];
  rooms: RoomSummary[];
  roles: RoleProfile[];
  activeRoleIds: string[];
  approvalCount: number;
  theme: Theme;
  workspaceId?: string;
  roomId?: string;
  onWorkspaceChange(id: string): void;
  onRoomChange(id: string): void;
  onAddWorkspace(): void;
  onWorkspaceSettings(workspace: Workspace): void;
  onAddRoom(): void;
  onManageRoles(): void;
  onRenameRoom(room: RoomSummary): void;
  onDeleteRoom(room: RoomSummary): void;
  onMention(handle: string): void;
  onConfigureRole(role: RoleProfile): void;
  onThemeChange(theme: Theme): void;
}

const roomTone: Record<RoomStatus, string> = {
  idle: "idle", discussing: "discuss", coding: "active", auditing: "audit",
  awaiting_approval: "warning", paused: "paused", interrupted_on_restart: "interrupted", stopping: "interrupted", needs_check: "danger",
};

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

export function Sidebar({
  workspaces, rooms, roles, activeRoleIds, approvalCount, theme, workspaceId, roomId, onWorkspaceChange, onRoomChange,
  onAddWorkspace, onWorkspaceSettings, onAddRoom, onManageRoles, onRenameRoom, onDeleteRoom, onMention, onConfigureRole, onThemeChange,
}: SidebarProps) {
  const [menu, setMenu] = useState<OpenMenu>();
  const closeMenu = useCallback(() => setMenu(undefined), []);
  const workspace = workspaces.find(({ id }) => id === workspaceId);
  const menuRoom = menu?.kind === "room" ? rooms.find(({ id }) => id === menu.roomId) : undefined;
  const themeName = themes.find(({ id }) => id === theme)?.label;
  const active = new Set(activeRoleIds);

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
    { key: "delete", label: "删除房间", Icon: Trash2, danger: true, run: () => onDeleteRoom(menuRoom) },
  ] : [];

  return (
    <aside className="harness-sidebar" aria-label="工作区与房间导航">
      <div className="harness-brand">
        <span className="harness-brand-mark" aria-hidden="true"><Layers3 size={18} strokeWidth={1.8} /></span>
        <span>myHarness</span>
      </div>

      <section className="harness-workspaces" aria-label="工作区">
        <div className="harness-nav-heading">
          <h2>工作区</h2>
          <button className="icon-button harness-nav-icon" type="button" aria-label="添加工作区" title="添加工作区" onClick={onAddWorkspace}>
            <Plus size={16} aria-hidden="true" />
          </button>
        </div>
        <button className="harness-workspace-picker" type="button" aria-label="选择工作区" aria-haspopup="menu" aria-expanded={menu?.kind === "workspace"}
          onClick={(event) => toggle({ kind: "workspace", anchor: event.currentTarget })}>
          <span className="harness-workspace-symbol"><FolderGit2 size={17} aria-hidden="true" /></span>
          <span className="harness-workspace-copy">
            <strong>{workspace?.name ?? "选择工作区"}</strong>
            {workspace && <small title={workspace.repoRoot}><GitBranch size={11} aria-hidden="true" /> {workspace.defaultBranch}</small>}
          </span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </section>

      <section className="harness-rooms" aria-labelledby="room-list-title">
        <div className="harness-nav-heading">
          <h2 id="room-list-title">房间</h2>
          <button className="icon-button harness-nav-icon" type="button" aria-label="新建房间" title="新建房间" onClick={onAddRoom} disabled={!workspaceId}>
            <Plus size={16} aria-hidden="true" />
          </button>
        </div>
        {rooms.length ? (
          <ul className="harness-room-list">
            {rooms.map((room) => {
              const status = statusLabels[room.status];
              const branch = room.taskState.taskBranch ?? workspace?.defaultBranch;
              const pending = room.id === roomId ? approvalCount : 0;
              return (
                <li key={room.id} className="harness-room-row" data-selected={room.id === roomId || undefined}>
                  <button className="harness-room-link" type="button" aria-current={room.id === roomId ? "page" : undefined}
                    aria-label={`${room.title}，${status}`} onClick={() => onRoomChange(room.id)} title={`${room.title} · ${status}`}>
                    <MessageSquare size={15} aria-hidden="true" />
                    <span className="harness-room-copy">
                      <strong>{room.title}</strong>
                      {branch && <small title={branch}><GitBranch size={11} aria-hidden="true" /> <span>{branch}</span></small>}
                    </span>
                    {pending > 0 ? <span className="harness-room-approvals" title={`${pending} 项待审批`}>{pending}</span>
                      : <i className="harness-room-dot" data-tone={roomTone[room.status]} aria-hidden="true" />}
                  </button>
                  <button className="icon-button harness-room-menu" type="button" aria-label={`房间操作 ${room.title}`} aria-haspopup="menu"
                    aria-expanded={menu?.kind === "room" && menu.roomId === room.id}
                    onClick={(event) => toggle({ kind: "room", roomId: room.id, anchor: event.currentTarget })}>
                    <Ellipsis size={17} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : <p className="harness-sidebar-empty">{workspaceId ? "此工作区还没有房间。" : "添加本地 Git 仓库后即可新建房间。"}</p>}
      </section>

      <section className="harness-sidebar-team" aria-labelledby="room-team-title">
        <div className="harness-nav-heading"><h2 id="room-team-title">团队角色</h2></div>
        {roles.length ? <ul className="harness-team-list">
          {roles.map((role) => <li key={role.id} data-role-tone={roleTone(role)}>
            <button type="button" className="harness-team-person" onClick={() => onMention(role.handle)} disabled={!roomId}
              aria-label={`点名 @${role.handle}`} title={`点名 @${role.handle}`}>
              <RoleAvatar role={role} size="sm" active={active.has(role.id)} />
              <span className="harness-team-copy"><strong>{role.displayName}</strong><small>{role.model ?? "默认模型"}</small></span>
              {active.has(role.id) && <span className="harness-team-active">运行中</span>}
            </button>
            <button type="button" className="icon-button harness-team-settings" aria-label={`配置 @${role.handle}`} title={`配置 @${role.handle}`}
              onClick={() => onConfigureRole(role)}><Settings2 size={14} aria-hidden="true" /></button>
          </li>)}
        </ul> : <p className="harness-sidebar-empty">在角色管理中添加协作者。</p>}
      </section>

      <div className="harness-sidebar-footer">
        <button className="harness-role-button" type="button" onClick={onManageRoles}>
          <SlidersHorizontal size={16} aria-hidden="true" /> 角色管理
        </button>
        <button className="harness-role-button harness-theme-button" type="button" aria-label="外观主题" aria-haspopup="menu"
          aria-expanded={menu?.kind === "theme"} onClick={(event) => toggle({ kind: "theme", anchor: event.currentTarget })}>
          <Palette size={16} aria-hidden="true" /> <span>{themeName}</span> <ChevronDown size={12} aria-hidden="true" />
        </button>
      </div>
      {menu && !!items.length && <NavigationMenu menu={menu} items={items}
        label={menu.kind === "workspace" ? "工作区选择" : menu.kind === "theme" ? "外观主题" : "房间操作"} onDismiss={closeMenu} />}
    </aside>
  );
}
