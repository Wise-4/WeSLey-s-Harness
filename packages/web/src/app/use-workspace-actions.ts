import type { Dispatch, SetStateAction } from "react";
import type { DeleteResult, RoleProfile } from "@myharness/shared";
import { api, ApiError, workspacePath, workspaceRooms } from "../shared/api.js";
import type { Selection, RoomLists } from "./app-model.js";
import type { WorkspaceUpdateInput } from "../shared/dialog-types.js";
import type { RoleInput, RoomSummary, Workspace } from "../shared/types.js";

interface WorkspaceActionDependencies {
  workspaceId?: string;
  workspaces: Workspace[];
  setWorkspaces: Dispatch<SetStateAction<Workspace[]>>;
  setRemovedWorkspaces: Dispatch<SetStateAction<Workspace[]>>;
  setRoomLists: Dispatch<SetStateAction<RoomLists | undefined>>;
  setRoles: Dispatch<SetStateAction<RoleProfile[]>>;
  selectRoom(selection: Selection): void;
  bumpRoomsAttempt(): void;
  setNav: Dispatch<SetStateAction<boolean>>;
}

export function useWorkspaceActions(deps: WorkspaceActionDependencies) {
  const { workspaceId, workspaces, setWorkspaces, setRemovedWorkspaces, setRoomLists, setRoles, selectRoom, bumpRoomsAttempt, setNav } = deps;

  async function registerWorkspace(input: { name: string; projectRoots: string[]; primaryProjectRoot: string }) {
    try {
      const created = await api<Workspace>("/workspaces", { body: input });
      setWorkspaces((current) => current.some(({ id }) => id === created.id) ? current : [...current, created]);
      selectRoom({ workspaceId: created.id });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409 || input.projectRoots.length !== 1) throw error;
      const refreshed = await api<Workspace[]>("/workspaces");
      setWorkspaces(refreshed);
      const existing = refreshed.find(({ projects }) => projects?.length === 1 && projects[0]!.repoRoot === input.projectRoots[0]);
      if (!existing) throw error;
      selectRoom({ workspaceId: existing.id });
    }
  }

  async function createRoom(title: string, projectRoot?: string) {
    if (!workspaceId) return;
    const created = await api<RoomSummary>(workspaceRooms(workspaceId), { body: { title, projectRoot } });
    setRoomLists((current) => ({
      workspaceId, includesArchive: current?.workspaceId === workspaceId && current.includesArchive,
      rooms: [created, ...(current?.workspaceId === workspaceId ? current.rooms.filter(({ id }) => id !== created.id) : [])],
    }));
    bumpRoomsAttempt();
    selectRoom({ workspaceId, roomId: created.id });
    setNav(false);
  }

  async function saveRole(input: RoleInput, id?: string) {
    const stored = await api<RoleProfile>(id ? "/roles/" + encodeURIComponent(id) : "/roles", { method: id ? "PUT" : "POST", body: input });
    setRoles((current) => id ? current.map((role) => role.id === id ? stored : role) : [...current, stored]);
  }

  async function saveWorkspaceSettings(id: string, input: WorkspaceUpdateInput) {
    const updated = await api<Workspace>(workspacePath(id), { method: "PATCH", body: input });
    setWorkspaces((values) => values.map((item) => item.id === id ? updated : item));
  }

  async function removeWorkspace(target: Workspace) {
    await api(workspacePath(target.id), { method: "DELETE" });
    const remaining = workspaces.filter(({ id }) => id !== target.id);
    setWorkspaces(remaining);
    setRemovedWorkspaces((current) => [...current.filter(({ id }) => id !== target.id), { ...target, deletedAt: Date.now() }]);
    if (workspaceId === target.id) selectRoom({ workspaceId: remaining[0]?.id });
    bumpRoomsAttempt();
  }

  async function loadRemovedWorkspaces() {
    const all = await api<Workspace[]>("/workspaces?includeDeleted=1");
    setRemovedWorkspaces(all.filter(({ deletedAt }) => deletedAt != null));
  }

  async function restoreWorkspace(id: string) {
    const restored = await api<Workspace>(workspacePath(id) + "/restore", { method: "POST" });
    setRemovedWorkspaces((current) => current.filter((item) => item.id !== id));
    setWorkspaces((current) => current.some((item) => item.id === id) ? current : [...current, restored]);
    selectRoom({ workspaceId: restored.id });
  }

  async function openDirectory(id: string, worktreeId?: string) {
    await api(workspacePath(id) + "/open", { body: { worktreeId } });
  }

  async function deleteRole(id: string) {
    await api<DeleteResult>("/roles/" + encodeURIComponent(id), { method: "DELETE" });
    setRoles((current) => current.filter((role) => role.id !== id));
  }

  return {
    registerWorkspace, createRoom, saveRole, saveWorkspaceSettings, removeWorkspace,
    loadRemovedWorkspaces, restoreWorkspace, openDirectory, deleteRole,
  };
}
