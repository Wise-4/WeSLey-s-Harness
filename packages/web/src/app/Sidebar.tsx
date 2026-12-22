import {
  Archive, ArchiveRestore, Check, ChevronDown, CircleAlert, Ellipsis, Folder, FolderGit2, GitMerge, Layers, Network, Palette, PanelLeftClose, Pencil, Plus, Search, Settings2,
  SlidersHorizontal, SquarePen, Trash2, Type, type LucideIcon,
} from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { InboxGroup, RoleProfile } from "@myharness/shared";
import { RoleAvatar } from "../shared/Avatar.js";
import { RoomSearch, type SearchSelection } from "./RoomSearch.js";
import { type OperatorProfile } from "../shared/preferences.js";
import { themes, type Theme } from "../shared/themes.js";
import { roomHeadline, type RoomSummary, type Workspace } from "../shared/types.js";
import { attentionRooms } from "./attention-model.js";
import "../styles/navigation.css";
import "../styles/attention.css";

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
  onDeleteWorkspace(workspace: Workspace): void;
  onOpenRemovedWorkspaces(): void;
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
  onReading(): void;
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

function WorkspaceSwitcher({ workspaces, workspaceId, onWorkspaceChange, onAddWorkspace, onWorkspaceSettings,
  onDeleteWorkspace, onOpenRemovedWorkspaces, dismiss }: Pick<SidebarProps, "workspaces" | "workspaceId" | "onWorkspaceChange" |
    "onAddWorkspace" | "onWorkspaceSettings" | "onDeleteWorkspace" | "onOpenRemovedWorkspaces"> & { dismiss():void }) {
  const [filter,setFilter] = useState("");
  const [manage,setManage] = useState(false);
  const term = filter.trim().toLowerCase();
  function directoryLabel(workspace: Workspace) {
    const full = workspace.repoRoot.replaceAll("\\","/").replace(/^\/(?:Users|home)\/[^/]+\//u,"~/");
    if (full.length <= 35) return full;
    const parts = full.split("/");
    const others = workspaces.filter(w=>w.name===workspace.name && w.id!==workspace.id);
    let depth = 2;
    while (depth < parts.length && others.some(w=>w.repoRoot.replaceAll("\\","/").endsWith("/" + parts.slice(-depth).join("/")))) depth++;
    const end = parts.at(-1)===workspace.name || (workspace.projects?.length ?? 0)>1 ? -1 : undefined;
    return "…/" + parts.slice(-depth,end).join("/");
  }
  const results = workspaces.filter(w => [w.name,w.repoRoot,...(w.projects ?? []).flatMap(p => [p.name,p.repoRoot])]
    .some(s=>s.toLowerCase().includes(term)));
  const groups = [
    {label:"多项目工作区", rows:results.filter(w=>(w.projects?.length ?? 1)>1), Icon:Layers},
    {label:"单项目工作区", rows:results.filter(w=>(w.projects?.length ?? 1)===1), Icon:FolderGit2},
  ];
  return <div className="mh-ws-picker">
    <div className="mh-ws-title"><strong>{manage ? "管理工作区" : "切换工作区"}</strong>
      <button type="button" role="menuitem" onClick={()=>setManage(!manage)}><Settings2 size={14}/>{manage ? "返回" : "管理"}</button>
    </div>
    <label className="mh-ws-search"><Search size={15}/>
      <input type="search" placeholder="搜索工作区、项目或路径" aria-label="搜索工作区、项目或路径"
        value={filter} onChange={e=>setFilter(e.target.value)} onKeyDown={e=>{
          if (e.nativeEvent.isComposing) { e.stopPropagation(); return; }
          if (e.key==="Escape" && filter) { e.preventDefault(); e.stopPropagation(); setFilter(""); }
          if (e.key==="Enter" && !manage && results[0]) {
            e.preventDefault(); dismiss(); onWorkspaceChange(groups.find(g=>g.rows.length)!.rows[0]!.id);
          }
        }} />
    </label>
    <div className="mh-ws-results">
    {groups.map(({label,rows,Icon})=>rows.length>0 && <section key={label} aria-label={label}>
      <h3>{label} · {rows.length}</h3>
      {rows.map(w=>{
        const active=w.id===workspaceId;
        const multi=(w.projects?.length ?? 1)>1;
        const directory=directoryLabel(w);
        return <div key={w.id} className="mh-ws-entry">
          <button type="button" role={manage?"menuitem":"menuitemradio"} aria-checked={!manage ? active : undefined}
            className="mh-navigation-item" title={w.repoRoot} onClick={()=>{
              dismiss(); if(manage) onWorkspaceSettings(w); else onWorkspaceChange(w.id);
            }}>
            {multi || w.defaultBranch ? <Icon size={16}/> : <Folder size={16}/>}<span><strong>{w.name}</strong>
              <small>{multi && w.projects!.length + " 个项目 · "}{directory}</small>
              {multi && <small className="mh-ws-members">{w.projects!.map(p=><span key={p.repoRoot}>{p.name}</span>)}</small>}
            </span>
            {manage ? <span className="mh-ws-edit">设置</span> : active && <Check className="mh-menu-check" size={15}/>}
          </button>
          {manage && <button type="button" className="icon-button" role="menuitem"
            aria-label={"移除工作区 " + w.name} title={"移除工作区 " + w.name}
            onClick={()=>{dismiss();onDeleteWorkspace(w)}}><Trash2 size={15}/></button>}
        </div>;
      })}
    </section>)}
    {!results.length && <p className="mh-sidebar-empty">没有匹配的工作区</p>}
    </div>
    <footer>{manage ? <button type="button" role="menuitem" onClick={()=>{dismiss();onOpenRemovedWorkspaces()}}>
      <ArchiveRestore size={15}/>恢复已移除工作区</button> :
      <button type="button" role="menuitem" onClick={()=>{dismiss();onAddWorkspace()}}><Plus size={15}/>添加工作区</button>}
    </footer>
  </div>;
}

function NavigationMenu({ menu, label, items, children, onDismiss }: { menu: OpenMenu; label: string; items: MenuItem[]; children?:ReactNode; onDismiss(): void }) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = ref.current!;
    const place = () => {
      const rect = menu.anchor.getBoundingClientRect();
      const width = Math.min(menu.kind === "workspace" ? Math.max(368, rect.width) : 174, window.innerWidth - 16);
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
    (element.querySelector("input") ?? element.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? element.querySelector("button"))?.focus();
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
    if (event.target instanceof HTMLInputElement && !event.key.startsWith("Arrow")) return;
    const entries = [...event.currentTarget.querySelectorAll("button")];
    const index = entries.findIndex((item) => item === document.activeElement);
    const next = index < 0 && event.key === "ArrowDown" ? Math.min(1,entries.length-1) :
      event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
      : event.key === "ArrowDown" ? (index + 1) % entries.length
      : event.key === "ArrowUp" ? (index + entries.length - 1) % entries.length : undefined;
    if (next !== undefined) {
      event.preventDefault();
      entries[next]?.focus();
    }
  }

  return createPortal(
    <div ref={ref} className="mh-navigation-menu" role="menu" aria-label={label} onKeyDown={keys}>
      {children}
      {items.map(({ key, label, detail, Icon, swatch, selected, danger, run }) => (
        <button key={key} type="button" tabIndex={-1} role={selected === undefined ? "menuitem" : "menuitemradio"}
          aria-checked={selected} className="mh-navigation-item" data-danger={danger || undefined}
          onClick={() => { dismiss(); run(); }}>
          {Icon && <Icon size={15} aria-hidden="true" />}
          {swatch && <i className="mh-theme-swatch" style={{ background: swatch }} aria-hidden="true" />}
          <span><strong>{label}</strong>{detail && <small>{detail}</small>}</span>
          {selected && <Check className="mh-menu-check" size={14} aria-hidden="true" />}
        </button>
      ))}
    </div>,
    document.body,
  );
}

function StrawMark() {
  return <svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true">
    <path d="M10 2.4 17 6.1 10 9.8 3 6.1 10 2.4Z" fill="currentColor" />
    <path d="m3 9.4 7 3.7 7-3.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" opacity=".68" />
    <path d="m3 12.8 7 3.7 7-3.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" opacity=".4" />
  </svg>;
}

export function Sidebar({
  workspaces, roles, rooms, readActivity, theme, profile, workspaceId, roomId, archivesOpen,
  onWorkspaceChange, onRoomChange, onAddWorkspace, onWorkspaceSettings, onAddRoom, onManageRoles, onRenameRoom, onDeleteRoom,
  onArchiveRoom, onToggleArchives, onSearchResult, onConfigureTeam, onOpenProfile, onInstructions, onThemeChange, onReading, onCollapseSidebar,
  onDeleteWorkspace, onOpenRemovedWorkspaces,
}: SidebarProps) {
  const [menu, setMenu] = useState<OpenMenu>();
  const [searchWorkspace, setSearchWorkspace] = useState<string>();
  const [attentionOnly, setAttentionOnly] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback(() => setMenu(undefined), []);
  const workspace = workspaces.find(({ id }) => id === workspaceId);
  const searchOpen = !!workspaceId && searchWorkspace === workspaceId;
  const menuRoom = menu?.kind === "room" ? rooms.find(({ id }) => id === menu.roomId) : undefined;
  const themeName = themes.find(({ id }) => id === theme)?.label;
  const grouped: Record<InboxGroup | "archived", RoomSummary[]> = { decision: [], running: [], merge: [], idle: [], archived: [] };
  for (const item of rooms) grouped[item.archivedAt != null ? "archived" : item.displayState?.inboxGroup ?? item.taskState.inboxGroup ?? "idle"].push(item);
  const attention = attentionRooms(rooms);
  const attentionCount = attention.size;
  const hasVisibleInbox = inboxGroups.some(({ id }) => grouped[id].some((item) => !attentionOnly || attention.has(item.id)));

  function toggle(next: OpenMenu) {
    setMenu((current) => current?.anchor === next.anchor ? undefined : next);
  }

  const items: MenuItem[] = menu?.kind === "theme" ? [
    ...themes.map((item) => ({ key: item.id, label: item.label, swatch: item.swatch,
      selected: item.id === theme, run: () => onThemeChange(item.id) })),
    { key: "reading", label: "字体与阅读", Icon: Type, run: onReading },
  ] : menuRoom ? [
    { key: "rename", label: "重命名", Icon: Pencil, run: () => onRenameRoom(menuRoom) },
    { key: "archive", label: menuRoom.archivedAt != null ? "恢复房间" : "归档房间",
      Icon: menuRoom.archivedAt != null ? ArchiveRestore : Archive, run: () => onArchiveRoom(menuRoom) },
    { key: "delete", label: "删除房间", Icon: Trash2, danger: true, run: () => onDeleteRoom(menuRoom) },
  ] : [];

  return (
    <aside className="mh-sidebar" aria-label="工作区与房间导航">
      <div className="mh-brand">
        <span className="mh-brand-identity">
          <span className="mh-brand-mark" aria-hidden="true"><StrawMark /></span>
          <span className="mh-brand-name">Straw</span>
        </span>
        {onCollapseSidebar && <button type="button" className="icon-button mh-brand-collapse"
          aria-label="收起侧栏" title="收起侧栏 (⌘\)" onClick={onCollapseSidebar}>
          <PanelLeftClose size={16} aria-hidden="true" />
        </button>}
      </div>

      <nav className="mh-sidebar-rail" aria-label="工作台工具">
        <button ref={searchButton} type="button" aria-label="搜索房间与消息" title="搜索房间与消息"
          aria-expanded={searchOpen} onClick={() => setSearchWorkspace(searchOpen ? undefined : workspaceId)} disabled={!workspaceId}>
          <Search size={17} aria-hidden="true" />搜索
        </button>
        <button type="button" aria-label="查看归档房间" title="查看归档房间"
          aria-pressed={!!archivesOpen} onClick={() => { setSearchWorkspace(undefined); onToggleArchives(); }} disabled={!workspaceId}>
          <Archive size={17} aria-hidden="true" />归档
        </button>
        <hr />
        <button type="button" aria-label="个人指令" title="个人指令" onClick={onInstructions}>
          <SquarePen size={17} aria-hidden="true" />指令
        </button>
        <button type="button" aria-label="团队配置" title="团队配置" onClick={onConfigureTeam}>
          <Network size={17} aria-hidden="true" />团队
        </button>
        <button type="button" aria-label="角色管理" title="角色管理" onClick={onManageRoles}>
          <SlidersHorizontal size={17} aria-hidden="true" />角色
        </button>
        <button className="mh-theme-button" type="button" aria-label="外观主题" title={`外观主题 · ${themeName}`}
          aria-haspopup="menu" aria-expanded={menu?.kind === "theme"} onClick={(event) => toggle({ kind: "theme", anchor: event.currentTarget })}>
          <Palette size={17} aria-hidden="true" />外观
        </button>
        <button type="button" onClick={onOpenProfile} aria-label="个人资料" title={`个人资料 · ${profile.name}`}>
          <RoleAvatar role={{ handle: "operator", displayName: profile.name, avatar: profile.avatar }} size="sm" />
        </button>
      </nav>
      <section className="mh-rooms" aria-label="会话">
        <header className="mh-nav-heading">
          <button className="mh-workspace-picker" type="button" aria-label="选择工作区" aria-haspopup="menu"
            aria-expanded={menu?.kind === "workspace"} title={workspace?.repoRoot}
            onClick={(event) => toggle({ kind: "workspace", anchor: event.currentTarget })}>
            <strong>{workspace?.name ?? "选择工作区"}</strong>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
          <button className="icon-button mh-new-room" type="button" aria-label="新建房间" title="新建房间" onClick={onAddRoom} disabled={!workspaceId}>
            <Plus size={16} aria-hidden="true" />
          </button>
        </header>
        {!searchOpen && <div className="mh-inbox-tools" role="group" aria-label="房间筛选">
          <button type="button" aria-pressed={!attentionOnly} onClick={() => setAttentionOnly(false)}>全部</button>
          <button type="button" aria-pressed={attentionOnly} aria-label={`待处理，${attentionCount} 个房间`} onClick={() => setAttentionOnly(true)}>
            <CircleAlert size={13} aria-hidden="true" /><span>待处理</span>
            <small className="mh-attention-count">{attentionCount}</small>
          </button>
        </div>}
        {searchOpen ? <RoomSearch key={workspaceId} workspaceId={workspaceId} currentRoomId={roomId}
          onClose={() => { setSearchWorkspace(undefined); searchButton.current?.focus(); }} onSelect={(hit) => {
          setSearchWorkspace(undefined);
          onSearchResult(hit);
        }} /> : <div className="mh-inbox">
          {(archivesOpen && !attentionOnly ? [...inboxGroups, archiveGroup] : inboxGroups).map(({ id, label }) => {
            const entries = attentionOnly ? grouped[id].filter((item) => attention.has(item.id)) : grouped[id];
            if (id === "archived" && !entries.length) return <p key={id} className="mh-sidebar-empty">暂无归档房间。</p>;
            if (!entries.length) return null;
            return <section key={id} className="mh-inbox-group" data-group={id} aria-labelledby={`inbox-${id}`}>
              <h3 id={`inbox-${id}`}>{label}<span className="mh-section-count">{entries.length}</span></h3>
              <ul className="mh-room-list">
                {entries.map((item) => {
                  const selected = item.id === roomId;
                  const unread = !selected && readActivity !== undefined && (item.lastActivityId ?? 0) > (readActivity[item.id] ?? 0);
                  const { label: status } = roomHeadline(item, roles);
                  const state = attention.get(item.id);
                  const project = workspace?.projects?.find(({ repoRoot }) => repoRoot === item.projectRoot);
                  const multiProject = (workspace?.projects?.length ?? 0) > 1;
                  return <li key={item.id} className="mh-room-row" data-selected={selected || undefined} data-attention={state?.level}>
                    <button className="mh-room-link" type="button" aria-current={selected ? "page" : undefined}
                      aria-label={`${item.title}，${multiProject && project ? project.name + "，": ""}${status}${unread ? "，有未读消息" : ""}`}
                      aria-description={state ? "待处理 · " + state.label : undefined}
                      title={`${item.title} · ${project ? project.name + " · " + project.repoRoot + " · " : ""}${status}`}
                      onClick={() => onRoomChange(item.id)}>
                      <span className="mh-room-indicator" aria-hidden="true">
                        {id === "merge" ? <GitMerge size={13} /> : id === "archived" ? <Archive size={13} /> : <i />}
                      </span>
                      <span className="mh-room-caption"><strong>{item.title}</strong>
                        {multiProject && project && <small className="mh-room-project" title={project.repoRoot}>{project.name}</small>}
                        {state && <small className="mh-room-attention" data-level={state.level} data-tone={state.reasons[0]?.tone}>{state.label}</small>}
                      </span>
                      {unread && <i className="mh-room-unread" aria-hidden="true" />}
                    </button>
                    <button className="icon-button mh-room-menu" type="button" aria-label={`房间操作 ${item.title}`} aria-haspopup="menu"
                      aria-expanded={menu?.kind === "room" && menu.roomId === item.id}
                      onClick={(event) => toggle({ kind: "room", roomId: item.id, anchor: event.currentTarget })}>
                      <Ellipsis size={16} aria-hidden="true" />
                    </button>
                  </li>;
                })}
              </ul>
            </section>;
          })}
          {!hasVisibleInbox && (attentionOnly || !archivesOpen) && <p className="mh-sidebar-empty">
            {attentionOnly ? "暂无待处理房间。" : workspaceId ? "暂无会话。点击 + 新建房间。" : "添加本地文件夹后即可新建房间。"}
          </p>}
        </div>}
      </section>

      {menu && <NavigationMenu menu={menu} items={items}
        label={menu.kind === "workspace" ? "工作区选择" : menu.kind === "theme" ? "外观主题" : "房间操作"} onDismiss={closeMenu}>
        {menu.kind==="workspace" && <WorkspaceSwitcher {...{workspaces,workspaceId,onWorkspaceChange,onWorkspaceSettings,
          onAddWorkspace,onDeleteWorkspace,onOpenRemovedWorkspaces}} dismiss={()=>{menu.anchor.focus();closeMenu()}}/>}
      </NavigationMenu>}
    </aside>
  );
}
