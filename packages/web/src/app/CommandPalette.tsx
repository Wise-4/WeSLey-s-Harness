import {
  Focus, FolderGit2, Layers, MessageSquare, Network, Palette, PanelLeft, PanelRight, Plus, Search,
  SlidersHorizontal, Sparkles, Terminal, UserRound, type LucideIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { DiffSourceKind, RoleProfile } from "@myharness/shared";
import type { Theme } from "../shared/themes.js";
import { dialogueStatusLabel, statusLabels, type RoomSummary, type Workspace } from "../shared/types.js";
import "../styles/command-palette.css";

interface Command {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords?: string;
  shortcut?: string;
  Icon: LucideIcon;
  run(): void;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/u.test(navigator.userAgent);
const mod = isMac ? "⌘" : "Ctrl";

export default function CommandPalette({
  workspaces, workspaceId, rooms, roomId, theme, inspector, sidebarCollapsed, roles, showGit = true,
  onClose, onWorkspaceChange, onRoomChange, onNewRoom, onToggleInspector, onToggleSidebar, onThemeChange,
  onFocusComposer, onOpenMemory, onManageRoles, onOpenProfile, onDiffSource, onConfigureTeam, onOverrideRole,
}: {
  workspaces: Workspace[];
  showGit?: boolean;
  workspaceId?: string;
  rooms: RoomSummary[];
  roomId?: string;
  theme: Theme;
  inspector: boolean;
  sidebarCollapsed: boolean;
  roles: RoleProfile[];
  onClose(): void;
  onWorkspaceChange(id: string): void;
  onRoomChange(id: string): void;
  onNewRoom(): void;
  onToggleInspector(): void;
  onToggleSidebar(): void;
  onThemeChange(theme: Theme): void;
  onFocusComposer(): void;
  onOpenMemory(): void;
  onManageRoles(): void;
  onOpenProfile(): void;
  onDiffSource(source: DiffSourceKind): void;
  onConfigureTeam(): void;
  onOverrideRole(roleId: string): void;
}) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => { input.current?.focus(); }, []);

  const commands = useMemo<Command[]>(() => {
    const actions: Command[] = [
      ...(workspaceId ? [{ id: "new-room", group: "操作", label: "新建房间", keywords: "create room 会话", Icon: Plus, run: onNewRoom }] : []),
      { id: "toggle-inspector", group: "操作", label: inspector ? "关闭工作舞台" : "打开工作舞台",
        hint: inspector ? "隐藏右侧面板" : "显示右侧面板", keywords: "inspector diff panel 右侧 面板", shortcut: `${mod} I`,
        Icon: PanelRight, run: onToggleInspector },
      { id: "toggle-sidebar", group: "操作", label: sidebarCollapsed ? "展开侧栏" : "折叠侧栏", keywords: "sidebar nav 侧栏",
        shortcut: `${mod} \\`, Icon: PanelLeft, run: onToggleSidebar },
      { id: "toggle-theme", group: "操作", label: theme === "dark" ? "切换到浅色主题" : "切换到深色主题",
        keywords: "theme dark light 外观 主题", Icon: Palette,
        run: () => onThemeChange(theme === "dark" ? "light" : "dark") },
      { id: "focus-composer", group: "操作", label: "聚焦输入框", keywords: "focus composer message 输入 消息", Icon: Focus, run: onFocusComposer },
      { id: "memory", group: "操作", label: "搜索项目记忆", keywords: "memory search 记忆 检索", Icon: Search, run: onOpenMemory },
      { id: "team", group: "操作", label: "团队配置", keywords: "team neon astra subagents", Icon: Network, run: onConfigureTeam },
      { id: "roles", group: "操作", label: "角色管理", keywords: "role manage 团队 角色", Icon: SlidersHorizontal, run: onManageRoles },
      { id: "profile", group: "操作", label: "个人资料", keywords: "profile 昵称 头像", Icon: UserRound, run: onOpenProfile },
      ...(roomId && showGit ? [
        { id: "diff-task", group: "Diff 来源", label: "Diff：任务工作树", keywords: "diff task worktree 工作树", Icon: Terminal,
          run: () => onDiffSource("task") },
        { id: "diff-working", group: "Diff 来源", label: "Diff：主仓库未提交改动", keywords: "diff working tree 未提交", Icon: Layers,
          run: () => onDiffSource("working_tree") },
        { id: "diff-branch", group: "Diff 来源", label: "Diff：本地分支对比", keywords: "diff branch 分支", Icon: FolderGit2,
          run: () => onDiffSource("branch") },
      ] : []),
    ];
    const roomCommands: Command[] = rooms.map((room) => ({
      id: "room:" + room.id, group: "房间", label: room.title, hint: room.displayState ? dialogueStatusLabel(room.displayState, roles) : statusLabels[room.status],
      keywords: "room 会话 " + room.title, Icon: MessageSquare, run: () => onRoomChange(room.id),
    }));
    const workspaceCommands: Command[] = workspaces.map((workspace) => ({
      id: "workspace:" + workspace.id, group: "工作区", label: workspace.name, hint: workspace.defaultBranch,
      keywords: "workspace repo 仓库 " + workspace.repoRoot, Icon: FolderGit2, run: () => onWorkspaceChange(workspace.id),
    }));
    const modelCommands: Command[] = roomId ? roles.map((role) => ({
      id: "model:" + role.id, group: "本房间角色", label: `设置 @${role.handle} 的会话`,
      hint: role.displayName, keywords: "role model reset 切换模型 重置会话", Icon: SlidersHorizontal, run: () => onOverrideRole(role.id),
    })) : [];
    return [...actions, ...roomCommands, ...workspaceCommands, ...modelCommands];
  }, [workspaces, workspaceId, rooms, roomId, theme, inspector, sidebarCollapsed, roles, showGit,
    onNewRoom, onToggleInspector, onToggleSidebar, onThemeChange, onFocusComposer, onOpenMemory, onManageRoles, onOpenProfile, onDiffSource, onConfigureTeam, onOverrideRole, onRoomChange, onWorkspaceChange]);

  const matches = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
    if (!tokens.length) return commands;
    return commands.filter((command) => {
      const haystack = `${command.label} ${command.hint ?? ""} ${command.keywords ?? ""} ${command.group}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
  }, [commands, query]);

  const active = Math.min(index, Math.max(0, matches.length - 1));

  function execute(command?: Command) {
    if (!command) return;
    onClose();
    command.run();
  }

  function keys(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!matches.length) return;
      setIndex((active + (event.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      execute(matches[active]);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  }

  let lastGroup = "";
  return <div className="mh-palette-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="mh-palette" role="dialog" aria-modal="true" aria-label="命令面板">
      <div className="mh-palette-search">
        <Search size={16} aria-hidden="true" />
        <input ref={input} role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={matches.length ? `${listId}-${active}` : undefined}
          placeholder="搜索命令、房间或工作区…" value={query} autoComplete="off" spellCheck={false}
          onChange={(event) => { setQuery(event.currentTarget.value); setIndex(0); }} onKeyDown={keys} />
        <kbd>esc</kbd>
      </div>
      <div className="mh-palette-list" role="listbox" id={listId} aria-label="命令">
        {matches.length === 0 && <p className="mh-palette-empty">没有匹配的命令</p>}
        {matches.map((command, position) => {
          const heading = command.group !== lastGroup ? command.group : undefined;
          lastGroup = command.group;
          const Icon = command.Icon;
          return <div key={command.id} className="mh-palette-group">
            {heading && <h3>{heading}</h3>}
            <button type="button" role="option" id={`${listId}-${position}`} aria-selected={position === active}
              data-active={position === active || undefined} data-current={command.id === "room:" + roomId || command.id === "workspace:" + workspaceId || undefined}
              onPointerMove={() => { if (position !== active) setIndex(position); }} onClick={() => execute(command)}>
              <Icon size={15} aria-hidden="true" />
              <span className="mh-palette-copy"><strong>{command.label}</strong>{command.hint && <small>{command.hint}</small>}</span>
              {command.shortcut && <kbd>{command.shortcut}</kbd>}
            </button>
          </div>;
        })}
      </div>
      <footer className="mh-palette-footer">
        <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
        <span><kbd>↵</kbd> 执行</span>
        <span className="mh-palette-brand"><Sparkles size={12} aria-hidden="true" /> {mod}K 随时唤起</span>
      </footer>
    </div>
  </div>;
}
