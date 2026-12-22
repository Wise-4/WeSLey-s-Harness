import { basename } from "node:path";
import { checkFolderRoot } from "./workspace-root.js";
import type { ManagedWorktree } from "@myharness/shared";
import { cleanOwnedWorktree, isGitAncestor, ownedWorktrees, registeredDefaultHead, type OwnedWorktree } from "../git/delivery.js";
import { GitConflictError, inspectRepository } from "../git/git-guard.js";
import { HttpError } from "../errors.js";
import type { RoomRecord, WorkspaceRecord } from "../storage/store.js";
import { conflict, type RoomStateOperations } from "./room-state.js";
import type { RoomStore } from "../storage/room-store.js";

export interface WorktreeContext {
  store: Pick<RoomStore, "getRoom">;
  dataDir: string;
  room: Pick<RoomStateOperations, "workspace" | "job"> & { closing(): boolean };
  maintenance: Pick<Set<string>, "has">;
}

function projectWorkspace(workspace: WorkspaceRecord, projectRoot: string): WorkspaceRecord {
  const project = workspace.projects?.find(({ repoRoot }) => repoRoot === projectRoot);
  return project ? { ...workspace, name: project.name, repoRoot: project.repoRoot, defaultBranch: project.defaultBranch,
    settings: project.settings } : workspace;
}

export function cleanableWorktree(target: OwnedWorktree, room: RoomRecord | undefined, ctx: WorktreeContext): boolean {
  if (ctx.room.closing() || ctx.room.job(target.roomId) || ctx.maintenance.has(target.roomId)) return false;
  if (room?.status === "paused") {
    const { worktreePath, organization } = room.taskState;
    return worktreePath !== target.path && (!worktreePath && basename(target.path) === room.id ||
      organization?.nodes.some(node => node.tier === "subagent" && node.worktree === target.path) === true);
  }
  return !room || room.status === "idle" &&
    (room.taskState.worktreePath !== target.path || !!room.taskState.finalCommitSha);
}

export async function lookupWorktree(workspaceId: string, id: string, ctx: WorktreeContext): Promise<OwnedWorktree> {
  const workspace = ctx.room.workspace(workspaceId);
  if (!/^[a-z0-9_-]+-\d+$/iu.test(id)) throw new HttpError(400, "Invalid managed worktree ID");
  const primary = workspace.projects?.[0]?.repoRoot ?? workspace.repoRoot;
  for (const project of workspace.projects ?? [workspace]) {
    if (!project.defaultBranch) continue;
    const [target] = await ownedWorktrees(project.repoRoot, ctx.dataDir, id).catch(() => []);
    if (!target) continue;
    const room = ctx.store.getRoom(target.roomId);
    if (room && (room.workspaceId !== workspaceId || (room.projectRoot ?? primary) !== project.repoRoot)) {
      throw new HttpError(404, "Managed worktree not found");
    }
    return target;
  }
  throw new HttpError(404, "Managed worktree not found");
}

export async function listManagedWorktrees(workspaceId: string, ctx: WorktreeContext): Promise<ManagedWorktree[]> {
  const workspace = ctx.room.workspace(workspaceId);
  const primary = workspace.projects?.[0]?.repoRoot ?? workspace.repoRoot;
  const projects = workspace.projects ?? [{ repoRoot: workspace.repoRoot, defaultBranch: workspace.defaultBranch }];
  try {
    const groups = await Promise.allSettled(projects.filter(project => project.defaultBranch).map(async (project) => {
      const projectView = projectWorkspace(workspace, project.repoRoot);
      const [targets, defaultHead] = await Promise.all([ownedWorktrees(project.repoRoot, ctx.dataDir), registeredDefaultHead(projectView)]);
      return Promise.all(targets.map(async (target): Promise<ManagedWorktree | undefined> => {
        const room = ctx.store.getRoom(target.roomId);
        if (room && (room.workspaceId !== workspaceId || (room.projectRoot ?? primary) !== project.repoRoot)) return;
        const canClean = cleanableWorktree(target, room, ctx);
        const category = !canClean ? "active" : target.dirty ? "dirty" :
          !defaultHead || !await isGitAncestor(project.repoRoot, target.head, defaultHead) ? "unmerged" :
          room?.taskState.finalCommitSha === target.head ? "merged" : "idle";
        return { ...target, roomTitle: room?.title, roomStatus: room?.status, canClean, category,
          canPrune: room?.status !== "paused" && (category === "merged" || category === "idle") };
      }));
    }));
    return groups.flatMap((group) => group.status === "fulfilled" ? group.value.filter((target) => target !== undefined) : []);
  } catch (error) {
    if (error instanceof GitConflictError) conflict(error.message);
    throw error;
  }
}

export async function cleanManagedWorktree(workspace: WorkspaceRecord, target: OwnedWorktree, expectedHead: string,
  confirmDirty: boolean, requireMerged: boolean, ctx: WorktreeContext) {
  if (requireMerged) {
    const project = projectWorkspace(workspace, target.repoRoot);
    const defaultHead = await registeredDefaultHead(project);
    if (!defaultHead || !await isGitAncestor(target.repoRoot, target.head, defaultHead)) {
      conflict("The task tip is not reachable from the default branch");
    }
  }
  return cleanOwnedWorktree(target.repoRoot, ctx.dataDir, target, expectedHead, confirmDirty);
}

export async function resolveWorkspaceOpenPath(workspace: WorkspaceRecord, worktreeId: string | undefined,
  ctx: WorktreeContext): Promise<string> {
  const target = worktreeId ? await lookupWorktree(workspace.id, worktreeId, ctx) : undefined;
  if (target && ctx.maintenance.has(target.roomId)) conflict("Worktree is waiting for Git maintenance");
  if (!target && !workspace.defaultBranch) {
    await checkFolderRoot(workspace.repoRoot);
    return workspace.repoRoot;
  }
  const path = target?.path ?? (await inspectRepository(workspace.repoRoot)).repoRoot;
  if (!worktreeId && path !== workspace.repoRoot) conflict("Registered repository root changed");
  return path;
}
