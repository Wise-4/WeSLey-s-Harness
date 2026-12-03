import {
  Check, ChevronDown, Ellipsis, FolderGit2, GitBranch, Layers3, Palette, Pencil, Plus, Settings2,
  SlidersHorizontal, Trash2, type LucideIcon,
} from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { RoleProfile, RoomStatus } from "@myharness/shared";
import { RoleAvatar, roleTone } from "./Avatar.js";
import { readSidebarSections, saveSidebarSections, type OperatorProfile, type SidebarSections } from "./preferences.js";
import { themes, type Theme } from "./themes.js";
import { statusLabels, type RoomDetail, type RoomSummary, type Workspace } from "./types.js";
import "./navigation.css";

interface SidebarProps {
  workspaces: Workspace[];
  rooms: RoomSummary[];
  roles: RoleProfile[];
  readActivity?: Readonly<Record<string, number>>;
  activeRoleIds: string[];
  approvalCount: number;
  theme: Theme;
  profile: OperatorProfile;
  room?: RoomDetail;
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
  onOverrideRole(role: RoleProfile): void;
  onOpenProfile(): void;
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

function SectionHeading({ id, title, count, collapsed, onToggle, children }: {
  id: string; title: string; count: number; collapsed: boolean; onToggle(): void; children?: ReactNode;
}) {
  return <div className="harness-nav-heading">
    <button type="button" className="harness-section-toggle" aria-expanded={!collapsed}
      title={collapsed ? `展开${title}` : `收起${title}`} onClick={onToggle}>
      <ChevronDown className="harness-section-arrow" size={13} aria-hidden="true" />
      <span role="heading" aria-level={2} id={`${id}-title`}>{title}</span>
      {collapsed && count > 0 && <span className="harness-section-count" aria-label={`${count} 项`}>{count}</span>}
    </button>
    {children}
  </div>;
}

export function Sidebar({
  workspaces, rooms, roles, readActivity, activeRoleIds, approvalCount, theme, profile, room, workspaceId, roomId,
  onWorkspaceChange, onRoomChange, onAddWorkspace, onWorkspaceSettings, onAddRoom, onManageRoles, onRenameRoom, onDeleteRoom,
  onMention, onConfigureRole, onOverrideRole, onOpenProfile, onThemeChange,
}: SidebarProps) {
  const [menu, setMenu] = useState<OpenMenu>();
  const [sections, setSections] = useState<SidebarSections>(readSidebarSections);
  const closeMenu = useCallback(() => setMenu(undefined), []);
  const workspace = workspaces.find(({ id }) => id === workspaceId);
  const menuRoom = menu?.kind === "room" ? rooms.find(({ id }) => id === menu.roomId) : undefined;
  const themeName = themes.find(({ id }) => id === theme)?.label;
  const active = new Set(activeRoleIds);

  function toggle(next: OpenMenu) {
    setMenu((current) => current?.anchor === next.anchor ? undefined : next);
  }

  function toggleSection(section: keyof SidebarSections) {
    setSections((current) => {
      const updated = { ...current, [section]: !current[section] };
      saveSidebarSections(updated);
      return updated;
    });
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

      <section className="harness-workspaces" aria-labelledby="workspace-section-title">
        <SectionHeading id="workspace-section" title="工作区" count={workspaces.length} collapsed={sections.workspaces}
          onToggle={() => toggleSection("workspaces")}>
          <button className="icon-button harness-nav-icon" type="button" aria-label="添加工作区" title="添加工作区" onClick={onAddWorkspace}>
            <Plus size={16} aria-hidden="true" />
          </button>
        </SectionHeading>
        {!sections.workspaces && <button className="harness-workspace-picker" type="button" aria-label="选择工作区" aria-haspopup="menu" aria-expanded={menu?.kind === "workspace"}
          onClick={(event) => toggle({ kind: "workspace", anchor: event.currentTarget })}>
          <span className="harness-workspace-symbol"><FolderGit2 size={17} aria-hidden="true" /></span>
          <span className="harness-workspace-copy">
            <strong>{workspace?.name ?? "选择工作区"}</strong>
            {workspace && <small title={workspace.repoRoot}><GitBranch size={11} aria-hidden="true" /> {workspace.defaultBranch}</small>}
          </span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>}
      </section>

      <section className="harness-rooms" aria-labelledby="room-section-title" data-collapsed={sections.rooms || undefined}>
        <SectionHeading id="room-section" title="房间" count={rooms.length} collapsed={sections.rooms}
          onToggle={() => toggleSection("rooms")}>
          <button className="icon-button harness-nav-icon" type="button" aria-label="新建房间" title="新建房间" onClick={onAddRoom} disabled={!workspaceId}>
            <Plus size={16} aria-hidden="true" />
          </button>
        </SectionHeading>
        {!sections.rooms && (rooms.length ? (
          <ul className="harness-room-list">
            {rooms.map((roomItem) => {
              const status = statusLabels[roomItem.status];
              const branch = roomItem.taskState.taskBranch;
              const selected = roomItem.id === roomId;
              const pending = selected ? approvalCount : 0;
              const unread = !selected && readActivity !== undefined && (roomItem.lastActivityId ?? 0) > (readActivity[roomItem.id] ?? 0);
              const activity = !selected && roomItem.status !== "idle" ? status : undefined;
              return (
                <li key={roomItem.id} className="harness-room-row" data-selected={roomItem.id === roomId || undefined}>
                  <button className="harness-room-link" type="button" aria-current={roomItem.id === roomId ? "page" : undefined}
                    aria-label={`${roomItem.title}，${status}${unread ? "，有未读消息" : ""}`} onClick={() => onRoomChange(roomItem.id)} title={`${roomItem.title} · ${status}`}>
                    <i className="harness-room-dot" data-tone={roomTone[roomItem.status]} aria-hidden="true" />
                    <span className="harness-room-copy">
                      <strong>{roomItem.title}</strong>
                      {activity && <small className="harness-room-activity">{activity}</small>}
                      {!activity && branch && <small title={branch}><GitBranch size={11} aria-hidden="true" /> <span>{branch}</span></small>}
                    </span>
                    {unread && <i className="harness-room-unread" aria-hidden="true" />}
                    {pending > 0 && <span className="harness-room-approvals" title={`${pending} 项待审批`}>{pending}</span>}
                  </button>
                  <button className="icon-button harness-room-menu" type="button" aria-label={`房间操作 ${roomItem.title}`} aria-haspopup="menu"
                    aria-expanded={menu?.kind === "room" && menu.roomId === roomItem.id}
                    onClick={(event) => toggle({ kind: "room", roomId: roomItem.id, anchor: event.currentTarget })}>
                    <Ellipsis size={17} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : <p className="harness-sidebar-empty">{workspaceId ? "此工作区还没有房间。" : "添加本地 Git 仓库后即可新建房间。"}</p>)}
      </section>

      <section className="harness-sidebar-team" aria-labelledby="team-section-title">
        <SectionHeading id="team-section" title="团队角色" count={roles.length} collapsed={sections.team}
          onToggle={() => toggleSection("team")} />
        {!sections.team && (roles.length ? <ul className="harness-team-list">
          {roles.map((role) => {
            const override = room?.sessions.find(({ roleId: sessionRoleId }) => sessionRoleId === role.id)?.override;
            const model = override?.model ?? role.model;
            return <li key={role.id} data-role-tone={roleTone(role)}>
              <button type="button" className="harness-team-person" onClick={() => onMention(role.handle)} disabled={!roomId}
                aria-label={`点名 @${role.handle}`} title={`点名 @${role.handle}`}>
                <RoleAvatar role={role} size="sm" active={active.has(role.id)} />
                <span className="harness-team-copy"><strong>{role.displayName}</strong></span>
                {active.has(role.id) && <span className="harness-team-active">运行中</span>}
              </button>
              <button type="button" className="harness-team-model" onClick={() => onOverrideRole(role)}
                aria-label={`${roomId ? "临时切换" : "配置"} @${role.handle} 的模型`}
                title={roomId ? `临时切换 @${role.handle} 的模型` : `未选择房间，打开 @${role.handle} 的全局角色配置`}>
                {model ?? "默认模型"}
              </button>
              <button type="button" className="icon-button harness-team-settings" aria-label={`配置 @${role.handle}`} title={`配置 @${role.handle}`}
                onClick={() => onConfigureRole(role)}><Settings2 size={14} aria-hidden="true" /></button>
            </li>;
          })}
        </ul> : <p className="harness-sidebar-empty">在角色管理中添加协作者。</p>)}
      </section>

      <div className="harness-sidebar-footer">
        <button className="harness-profile-button" type="button" onClick={onOpenProfile} title="个人资料">
          <RoleAvatar role={{ handle: "operator", displayName: profile.name, avatar: profile.avatar }} size="sm" />
          <span><strong>{profile.name}</strong><small>个人资料</small></span>
        </button>
        <div className="harness-footer-actions">
          <button className="harness-role-button" type="button" onClick={onManageRoles}>
            <SlidersHorizontal size={16} aria-hidden="true" /> 角色管理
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
