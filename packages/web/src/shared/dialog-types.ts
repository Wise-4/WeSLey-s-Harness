import type {
  DeliveryPreview, EndTaskInput, PreviousProcessAcknowledgement, RoleProfile, TeamConfig, WorkspaceSettingsUpdate,
} from "@myharness/shared";
import type { OverrideInput, RoleInput, RolePreset, RoomDetail, RoomSummary, Workspace } from "./types.js";

export type WorkspaceUpdateInput = WorkspaceSettingsUpdate & { name?: string; projectRoots?: string[]; primaryProjectRoot?: string };

export type DialogRequest =
  | { kind: "workspace" | "room" | "reading" }
  | { kind: "detachProcesses"; roomId: string; title: string; acknowledgement: PreviousProcessAcknowledgement }
  | { kind: "workspaceSettings" | "worktrees"; workspace: Workspace }
  | { kind: "deleteWorkspace"; workspace: Workspace }
  | { kind: "removedWorkspaces" }
  | { kind: "delivery"; room: RoomSummary }
  | { kind: "endTask"; room: RoomSummary; input: EndTaskInput }
  | { kind: "roles"; roleId?: string }
  | { kind: "renameRoom" | "deleteRoom"; room: RoomSummary }
  | { kind: "team"; room?: RoomSummary }
  | { kind: "override" | "deleteRole"; roleId: string };

export interface DialogsProps {
  dialog: DialogRequest;
  roles: RoleProfile[];
  presets: RolePreset[];
  workspaces: Workspace[];
  workspace?: Workspace;
  room?: RoomDetail;
  onClose(): void;
  onRegisterWorkspace(input: { name: string; projectRoots: string[]; primaryProjectRoot: string }): Promise<void>;
  onCreateRoom(title: string, projectRoot?: string): Promise<void>;
  onRenameRoom(roomId: string, title: string): Promise<void>;
  onDeleteRoom(roomId: string): Promise<void>;
  onDetachProcesses(roomId: string, acknowledgement: PreviousProcessAcknowledgement): Promise<void>;
  onSaveTeam(roomId: string, team: TeamConfig): Promise<void>;
  onSaveWorkspace(workspaceId: string, input: WorkspaceUpdateInput): Promise<void>;
  onHistoryArchived(): void;
  onDeleteWorkspace(workspace: Workspace): Promise<void>;
  onRestoreWorkspace(workspaceId: string): Promise<void>;
  onLoadRemovedWorkspaces(): Promise<void>;
  removedWorkspaces: Workspace[];
  onOpenDirectory(workspaceId: string, worktreeId?: string): Promise<void>;
  onWorktreeRemoved(): void;
  onManageWorktrees(workspace: Workspace): void;
  onConfirmDelivery(roomId: string, preview: DeliveryPreview): Promise<void>;
  onEndTask(roomId: string, input: EndTaskInput): Promise<void>;
  onSaveRole(input: RoleInput, id?: string): Promise<void>;
  onDeleteRole(roleId: string): Promise<void>;
  onRequestDeleteRole(roleId: string): void;
  onOverrideRole(roleId: string, input: OverrideInput, resumeEpoch?: number): Promise<void>;
  onResetRoleSession(roleId: string): Promise<void>;
}
