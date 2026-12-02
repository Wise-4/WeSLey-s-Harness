import { ChevronDown, FolderGit2, GitBranch, MessageSquare, Plus, SlidersHorizontal, Workflow } from "lucide-react";
import type { RoomStatus } from "@myharness/shared";
import { statusLabels, type RoomSummary, type Workspace } from "./types.js";
import "./navigation.css";

interface SidebarProps {
  workspaces: Workspace[];
  rooms: RoomSummary[];
  workspaceId?: string;
  roomId?: string;
  onWorkspaceChange(id: string): void;
  onRoomChange(id: string): void;
  onAddWorkspace(): void;
  onAddRoom(): void;
  onManageRoles(): void;
}

const roomTone: Record<RoomStatus, string> = {
  idle: "idle", discussing: "discuss", coding: "active", auditing: "audit",
  awaiting_approval: "warning", paused: "paused", interrupted_on_restart: "interrupted", stopping: "interrupted", needs_check: "danger",
};

export function Sidebar({
  workspaces, rooms, workspaceId, roomId, onWorkspaceChange, onRoomChange, onAddWorkspace, onAddRoom, onManageRoles,
}: SidebarProps) {
  const workspace = workspaces.find(({ id }) => id === workspaceId);

  return (
    <aside className="harness-sidebar" aria-label="工作区与房间导航">
      <div className="harness-brand">
        <span className="harness-brand-mark" aria-hidden="true"><Workflow size={18} strokeWidth={2.2} /></span>
        <span>myHarness</span>
      </div>

      <section className="harness-workspaces" aria-label="工作区">
        <div className="harness-nav-heading">
          <label htmlFor="workspace-picker">工作区</label>
          <button className="icon-button harness-nav-icon" type="button" aria-label="添加工作区" title="添加工作区" onClick={onAddWorkspace}>
            <Plus size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="harness-workspace-picker">
          <FolderGit2 size={16} aria-hidden="true" />
          <select
            id="workspace-picker"
            value={workspaceId ?? ""}
            disabled={!workspaces.length}
            onChange={(event) => onWorkspaceChange(event.target.value)}
          >
            <option value="" disabled>{workspaces.length ? "选择工作区" : "尚未添加工作区"}</option>
            {workspaces.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </div>
        {workspace && (
          <div className="harness-workspace-branch" title={workspace.repoRoot}>
            <GitBranch size={13} aria-hidden="true" />
            <span>{workspace.defaultBranch}</span>
          </div>
        )}
      </section>

      <section className="harness-rooms" aria-labelledby="room-list-title">
        <div className="harness-nav-heading">
          <h2 id="room-list-title">房间</h2>
          <button className="harness-new-room" type="button" onClick={onAddRoom} disabled={!workspaceId}>
            <Plus size={15} aria-hidden="true" /> 新建房间
          </button>
        </div>
        {rooms.length ? (
          <ul className="harness-room-list">
            {rooms.map((room) => {
              const status = statusLabels[room.status];
              return (
                <li key={room.id}>
                  <button
                    className="harness-room-link"
                    type="button"
                    aria-current={room.id === roomId ? "page" : undefined}
                    aria-label={`${room.title}，${status}`}
                    onClick={() => onRoomChange(room.id)}
                    title={`${room.title} · ${status}`}
                  >
                    <MessageSquare size={15} aria-hidden="true" />
                    <span>{room.title}</span>
                    <i className="harness-room-dot" data-tone={roomTone[room.status]} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="harness-sidebar-empty">{workspaceId ? "此工作区还没有房间。" : "添加本地 Git 仓库后即可新建房间。"}</p>
        )}
      </section>

      <div className="harness-sidebar-footer">
        <button className="harness-role-button" type="button" onClick={onManageRoles}>
          <SlidersHorizontal size={16} aria-hidden="true" /> 角色管理
        </button>
      </div>
    </aside>
  );
}
