import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { branchNameIssue, type OrganizationState, type DiffReviewVersion, type DiffSourceKind, type DiffSourceResult, type GitSnapshot,
  type LocalBranches, type ManagedWorktree, type RoomFileSource, type TaskCheckpoint, type TaskState,
  type WorktreePruneResult, type WorktreeSetup } from "@myharness/shared";
import { addBranchWorktree, git, temporaryDirectory, checkNoGitOperation, checkProtectedCommitRange, copyProtectedWorkspaceFiles, createTaskWorktree, currentHead, diff, equalSnapshot, GitConflictError,
  inspectRepository, protectWorkspacePaths, registeredWorktrees, removeRoomWorktrees, restore, roomTaskFileRoot, snapshot, updateCheckpointRefs, worktreeHasUnprotectedChanges } from "../git/git-guard.js";
import { DiffSourceError, inspectDiffSource, listLocalBranches } from "../git/diff-sources.js";
import { WorktreeProtectionError } from "../git/worktree-environment.js";
import { cleanOwnedWorktree, deliveryPreflight, isGitAncestor, mergeDelivery, openWorkspacePath, ownedWorktrees,
  prepareRoomTaskWorktree, registeredDefaultHead, removeRoomRefs, type DeliveryHeads, type OwnedWorktree } from "../git/delivery.js";
import { processTreeIsAlive, ProcessExitUnconfirmedError } from "../process/process-supervisor.js";
import type { RoomEvent, RoomRecord, Store, WorkspaceRecord } from "../storage/store.js";
import { HttpError } from "../errors.js";
import { conflict, errorMessage, system, type RoomStateOperations } from "./room-state.js";
import type { Job } from "./turn-types.js";
import type { TurnRunner } from "./turn-runner.js";
import { runWorkspaceSetup } from "./workspace-setup.js";

export interface ExperimentScene {
  repoRoot: string;
  head: string;
  tree?: string;
}

interface RecordedCheckpoint {
  taskBranch: string;
  worktreePath: string;
  snapshot: GitSnapshot;
  before: GitSnapshot;
}


async function worktreeExists(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) {
      throw new GitConflictError("Task worktree is not a real directory");
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export class WorkspaceProvisioningError extends WorktreeProtectionError {
  constructor() {
    super("Could not safely provision protected workspace files");
  }
}

export function taskLocation({ worktreePath, branch, baseCommitSha }: Awaited<ReturnType<typeof createTaskWorktree>>) {
  return { worktreePath, taskBranch: branch, baseCommitSha };
}

interface DeliveryContext extends RoomStateOperations {
  closing(): boolean;
  resetState(room: RoomRecord, state: TaskState): RoomRecord;
}

export class DeliveryService {
  private readonly delivering = new Set<string>();

  constructor(private readonly store: Store, private readonly dataDir: string,
    private readonly turns: Pick<TurnRunner, "retirePool" | "execute">,
    private readonly maintenance: Pick<Set<string>, "add" | "has">, private readonly room: DeliveryContext) {}

  taskWorkspace(room: RoomRecord): WorkspaceRecord {
    const workspace = this.room.projectWorkspace(room);
    const target = room.taskState.organization?.target;
    return target ? { ...workspace, ...target } : workspace;
  }

  async branchBases(room: RoomRecord) {
    const output = await git(this.room.project(room).repoRoot,
      ["for-each-ref", "--format=%(refname:strip=2)%00%(objectname)", "refs/heads"], { isolated: true });
    return output.split(/\r?\n/u).flatMap(line => {
      const [branch, head] = line.split("\0");
      return branch && head && !branch.startsWith("feat/myharness-") ? [{branch,head}] : [];
    });
  }

  async newTarget(room: RoomRecord, name: string, from: string, head: string) {
    const issue = branchNameIssue(name);
    if (issue) throw new HttpError(400, issue);
    const root = this.room.project(room).repoRoot;
    await git(root, ["check-ref-format", "refs/heads/" + name], { isolated: true })
      .catch(() => { throw new HttpError(400, "无效的新分支名称"); });
    const bases = await this.branchBases(room);
    if (bases.find(item => item.branch === from)?.head !== head) conflict("起点已变化，请刷新并核对分支。");
    if (bases.some(item => item.branch === name || item.branch.startsWith(name + "/") || name.startsWith(item.branch + "/"))) {
      conflict("新分支与已有分支重名或路径冲突。请选择其他名称。");
    }
    return { repoRoot: join(await realpath(this.dataDir), "branches", randomUUID()), defaultBranch:name,
      head, createdFrom:from, pendingCreation:true };
  }

  // 目标在接受请求的事务中先落库，重复请求不会再拉分支。中断后只接管同路径、同引用、同提交的检出。
  async createTarget(job: Job, target: NonNullable<OrganizationState["target"]>) {
    const room = this.room.current(job);
    const root = this.room.project(room).repoRoot;
    const existing = (await registeredWorktrees(root)).find(entry => entry.path === target.repoRoot);
    if (!existing) {
      const base = (await this.branchBases(room)).find(b => b.branch === target.createdFrom);
      if (!base || base.head !== target.head) conflict("创建工作树前基线已改变，未创建分支。");
      this.room.current(job);
      await addBranchWorktree(root, target.repoRoot, target.defaultBranch, base.head);
    }
    await this.validateTaskTarget(room, target);
  }

  async proposalTargets(room: RoomRecord, requested: string | undefined, hints: string) {
    const workspace = this.room.projectWorkspace(room);
    const entries = await registeredWorktrees(workspace.repoRoot);
    const targets = entries.flatMap(({ path, head, ref, blocked }) =>
      head && !blocked && ref?.startsWith("refs/heads/") && !ref.startsWith("refs/heads/feat/myharness-")
        ? [{ repoRoot: path, defaultBranch: ref.slice("refs/heads/".length), head }] : []);
    const main = targets.find(entry => entry.repoRoot === workspace.repoRoot);
    const exact = requested?.replaceAll("\\", "/");
    const normalized = hints.replaceAll("\\", "/");
    const clauses = normalized.split(/[\r\n。；;！!？?]/u);
    const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const aliases = ({ repoRoot, defaultBranch }: (typeof targets)[number]) =>
      [repoRoot.replaceAll("\\", "/"), defaultBranch, basename(repoRoot)];
    const negation = /(?:不|禁止|避免|排除|别|勿|保留|\b(?:not|avoid|except|exclude|never)\b)/iu;
    let uncertain = false;
    const matches = targets.filter(target => {
      const names = aliases(target);
      if (exact) return names.includes(exact);
      if (basename(target.repoRoot) === basename(workspace.repoRoot)) names.pop();
      // File links may cite evidence in a different checkout. Only whole checkout names identify a target.
      const pattern = new RegExp("(?<![a-zA-Z0-9_./-])(?:" + names.map(escape).join("|") + ")(?![a-zA-Z0-9_./-])", "u");
      const mentions = clauses.filter(clause => pattern.test(clause));
      if (mentions.some(clause => negation.test(clause))) uncertain = true;
      return mentions.length > 0;
    });
    const declared = /(?:目标\s*(?:工作树|分支)|(?:原|对应的)\s*工作树|linked worktree|target branch)\s*(?:[:：为是]\s*)?(?:`([^`]+)`|([^\s，,。；;！!？?、]+))?/giu;
    for (const [, quoted, plain] of normalized.matchAll(declared)) {
      const name = quoted ?? plain;
      if (!name || !matches.some(target => aliases(target).includes(name))) uncertain = true;
    }
    const [selected] = matches;
    const linkedFile = !selected && targets.some(target => target !== main && normalized.includes(target.repoRoot.replaceAll("\\", "/") + "/"));
    let targetIssue: string | undefined;
    if (!targets.length) {
      targetIssue = "当前仓库没有可用的本地分支工作树。";
    } else if (matches.length > 1) {
      targetIssue = "这份方案指向多个工作树，请选择目标分支。";
    } else if (uncertain || linkedFile || exact && !selected) {
      targetIssue = "无法确认方案指定的工作树，请选择目标分支。";
    } else if (!selected && main?.defaultBranch !== workspace.defaultBranch) {
      targetIssue = "工作区分支已变化，请确认执行目标。";
    }
    return { targets, selected: targetIssue ? undefined : selected ?? main, targetIssue };
  }

  async validateTaskTarget(room: RoomRecord, target = room.taskState.organization?.target): Promise<void> {
    if (!target) return;
    const { repoRoot } = this.room.project(room);
    const entries = await registeredWorktrees(repoRoot);
    const entry = entries.find(item => item.path === target.repoRoot);
    if (!entry || entry.blocked || entry.ref !== "refs/heads/" + target.defaultBranch) {
      conflict("当前任务的目标工作树已换分支或不可用：" + target.repoRoot);
    }
    if (!room.taskState.worktreePath && target.head && entry.head !== target.head) {
      conflict("目标分支已有新提交，请重新核对方案基线。");
    }
  }

  async taskDiff(room: RoomRecord) {
    const { worktreePath, baseCommitSha } = room.taskState;
    try {
      if (worktreePath && baseCommitSha && await worktreeExists(worktreePath)) {
        return await this.reviewDiff(room, worktreePath, baseCommitSha);
      }
    } catch (error) {
      return { error: errorMessage(error) };
    }
  }

  private async reviewDiff(room: RoomRecord, root: string, base: string) {
    const scene = await snapshot(root);
    const change = await diff(root, base, scene);
    const { taskBranch, finalCommitSha, lastAuditedTreeSha, team } = room.taskState;
    const { head, indexTree, worktreeTree: tree } = scene;
    const id = createHash("sha256").update(JSON.stringify([room.id, taskBranch, base, head, indexTree, tree]))
      .update(change.patch).digest("hex");
    const review: DiffReviewVersion = { id, head, tree, dispatchable: room.archivedAt == null && room.status === "idle" && !!team &&
      head === finalCommitSha && indexTree === tree && tree === lastAuditedTreeSha };
    return { ...change, review };
  }

  async taskSnapshot(path: string | undefined): Promise<GitSnapshot | undefined> {
    if (!path || !await worktreeExists(path)) return;
    try {
      return await snapshot(path);
    } catch (error) {
      if (await worktreeExists(path)) throw error;
    }
  }

  async removeWorktrees(room: RoomRecord) {
    const workspace = this.room.projectWorkspace(room);
    await removeRoomWorktrees(workspace.repoRoot, this.dataDir, room.id);
    await removeRoomRefs(workspace, room.id);
  }

  private deliveryTask(room: RoomRecord) {
    const { taskBranch, finalCommitSha, lastAuditedTreeSha } = room.taskState;
    if (!taskBranch || !finalCommitSha || !lastAuditedTreeSha || !taskBranch.startsWith("feat/myharness-" + room.id + "-")) {
      conflict("Room has no audited task commit to deliver");
    }
    return { taskBranch, finalCommitSha, lastAuditedTreeSha };
  }

  async deliveryPreflight(roomId: string) {
    const room = this.room.getRoom(roomId);
    try {
      const workspace = await this.deliveryWorkspace(room);
      const preview = await deliveryPreflight(workspace, this.deliveryTask(room));
      const { baseCommitSha: baseHead, deliveryTarget, organization, deliveredTaskSha } = room.taskState;
      const originalBranch = deliveryTarget?.originalBranch ?? preview.defaultBranch;
      // 最新一次对话可以与待交付提交无关。仅用原任务的提案和起点解释交付目标。
      const owner = organization?.engineering?.result?.commit === preview.taskHead ? organization : undefined;
      const proposalId = deliveryTarget?.proposalEventId ?? owner?.conversationPlanEventId;
      const plan = proposalId ? this.store.getEvent(room.workspaceId,proposalId)?.payload as
        {newBranch?:string; worktree?:string} | undefined : undefined;
      const proposedBranch = plan?.newBranch ?? (plan?.worktree && !branchNameIssue(plan.worktree) ? plan.worktree : undefined);
      const alternatives: {branch:string;checkedOut:boolean}[] = [];
      if (baseHead === preview.defaultHead && deliveredTaskSha !== preview.taskHead && preview.mode === "fast_forward") {
        const [branches, trees] = await Promise.all([this.branchBases(room),registeredWorktrees(workspace.repoRoot)]);
        const refs = new Map(trees.map(tree=>[tree.ref,tree]));
        for (const {branch,head} of branches) {
          const tree=refs.get("refs/heads/"+branch);
          if (branch !== preview.defaultBranch && !tree?.blocked && head===baseHead && !branchNameIssue(branch))
            alternatives.push({branch,checkedOut:!!tree});
        }
      }
      const baseBranch = deliveryTarget?.baseBranch ?? owner?.target?.createdFrom ?? originalBranch;
      return { ...preview, baseHead, baseBranch, originalBranch, proposedBranch, alternatives, targetVersion:deliveryTarget?.version };
    } catch (error) {
      if (error instanceof GitConflictError) conflict(error.message);
      throw error;
    }
  }

  private async deliveryWorkspace(room: RoomRecord) {
    const workspace = this.room.projectWorkspace(room);
    const target = room.taskState.deliveryTarget ?? room.taskState.organization?.target;
    if (!target) return workspace;
    const { repoRoot, defaultBranch } = target;
    await this.validateTaskTarget(room, { repoRoot, defaultBranch });
    return { ...workspace, repoRoot, defaultBranch };
  }

  async changeDeliveryTarget(roomId: string, input: DeliveryHeads & {branch:string;expectedBranch:string}) {
    const room = this.room.getRoom(roomId);
    this.room.available(room);
    if (room.archivedAt != null || this.room.job(roomId) || room.status !== "idle" ||
        this.delivering.has(room.workspaceId)) conflict("请等待当前操作结束后再调整交付目标。");
    this.maintenance.add(roomId);
    this.delivering.add(room.workspaceId);
    try {
      const preview = await this.deliveryPreflight(roomId);
      const {branch} = input;
      const choice = preview.alternatives.find(item=>item.branch===branch);
      if (!choice || preview.defaultBranch!==input.expectedBranch || preview.targetVersion!==input.expectedTargetVersion ||
          preview.defaultHead!==input.expectedDefaultHead || preview.taskHead!==input.expectedTaskHead)
        conflict("交付目标或起点已变化，请重新预检。");
      const root = this.room.project(room).repoRoot;
      const ref = "refs/heads/" + branch;
      let entry = (await registeredWorktrees(root)).find(tree=>tree.ref===ref);
      if (!entry && !choice.checkedOut) {
        const path = join(await realpath(this.dataDir),"branches",randomUUID());
        await mkdir(dirname(path),{recursive:true});
        // Git 仅检出已选本地分支。禁止隐式创建、跟踪远程分支或覆盖其他工作树。
        await temporaryDirectory(hooksPath => git(root,["worktree","add","--no-guess-remote","--",path,branch],
          {hooksPath,isolated:true})).catch(()=>conflict("工作树创建失败，请核对同名分支或并发检出。"));
        entry = (await registeredWorktrees(root)).find(tree=>tree.path===path && tree.ref===ref);
      }
      if (!entry || entry.blocked || entry.head!==preview.baseHead) conflict("所选分支已偏离任务基线。");
      await checkNoGitOperation(entry.path);
      if (await worktreeHasUnprotectedChanges(entry.path,{includeIgnored:false,isolated:true}))
        conflict("所选工作树有未提交改动，请先保留现场。");
      const target = { ...room.taskState.deliveryTarget, repoRoot:entry.path,defaultBranch:branch,
        version:randomUUID(),originalBranch:preview.originalBranch,baseBranch:preview.baseBranch };
      const task = this.deliveryTask(room);
      const next = await deliveryPreflight({...this.room.projectWorkspace(room),...target},task);
      if (next.mode!=="fast_forward" || next.defaultHead!==preview.baseHead || next.taskHead!==preview.taskHead)
        conflict("新目标需要重新验证，未改变原交付目标。");
      await this.validateTaskTarget(room, target);
      this.room.change(this.room.getRoom(roomId), "idle", { deliveryTarget: target },
        system("work_progress","交付目标已调整为 "+branch+"，尚未合入。",{
          stage:"retargeted",taskSourceEventId:target.sourceEventId,previousBranch:input.expectedBranch,
          branch,head:preview.baseHead,commit:next.taskHead,
        }));
      return await this.deliveryPreflight(roomId);
    } catch(error) {
      if (error instanceof GitConflictError) conflict(error.message);
      throw error;
    } finally {
      this.delivering.delete(room.workspaceId);
      this.room.releaseMaintenance(roomId);
    }
  }

  async deliver(roomId: string, heads: DeliveryHeads) {
    const room = this.room.getRoom(roomId);
    const workspace = this.taskWorkspace(room);
    this.room.available(room);
    if (this.room.job(roomId) || room.status !== "idle" || this.delivering.has(workspace.id)) conflict("Room or workspace is busy");
    this.maintenance.add(roomId);
    this.delivering.add(workspace.id);
    try {
      const task = this.deliveryTask(room);
      if (room.taskState.deliveryTarget?.version !== heads.expectedTargetVersion)
        conflict("交付目标已更改，旧确认已失效，请重新预检。");
      if (heads.expectedTargetVersion && heads.expectedDefaultHead !== room.taskState.baseCommitSha)
        conflict("校正后的目标已偏离验收起点，请重新验证。");
      await this.turns.retirePool((key) => key.roomId === roomId);
      if (this.room.getRoom(roomId).taskState.ownedProcessIds?.some(processTreeIsAlive)) conflict("Room processes still need verification");
      const result = await mergeDelivery(await this.deliveryWorkspace(room), task, heads);
      this.room.change(this.room.getRoom(roomId), "idle", { deliveredTaskSha: task.finalCommitSha });
      return result;
    } catch (error) {
      if (error instanceof GitConflictError || error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      this.delivering.delete(workspace.id);
      this.room.releaseMaintenance(roomId);
    }
  }

  private cleanableWorktree(target: OwnedWorktree, room: RoomRecord | undefined): boolean {
    if (this.room.closing() || this.room.job(target.roomId) || this.maintenance.has(target.roomId)) return false;
    if (room?.status === "paused") {
      const { worktreePath, organization } = room.taskState;
      return worktreePath !== target.path && (!worktreePath && basename(target.path) === room.id ||
        organization?.nodes.some(node => node.tier === "subagent" && node.worktree === target.path) === true);
    }
    return !room || room.status === "idle" &&
      (room.taskState.worktreePath !== target.path || !!room.taskState.finalCommitSha);
  }

  private projectWorkspace(workspace: WorkspaceRecord, projectRoot: string): WorkspaceRecord {
    const project = workspace.projects?.find(({ repoRoot }) => repoRoot === projectRoot);
    return project ? { ...workspace, name: project.name, repoRoot: project.repoRoot, defaultBranch: project.defaultBranch,
      settings: project.settings } : workspace;
  }

  private async lookupWorktree(workspaceId: string, id: string): Promise<OwnedWorktree> {
    const workspace = this.room.workspace(workspaceId);
    if (!/^[a-z0-9_-]+-\d+$/iu.test(id)) throw new HttpError(400, "Invalid managed worktree ID");
    const primary = workspace.projects?.[0]?.repoRoot ?? workspace.repoRoot;
    for (const project of workspace.projects ?? [{ repoRoot: workspace.repoRoot }]) {
      const [target] = await ownedWorktrees(project.repoRoot, this.dataDir, id).catch(() => []);
      if (!target) continue;
      const room = this.store.getRoom(target.roomId);
      if (room && (room.workspaceId !== workspaceId || (room.projectRoot ?? primary) !== project.repoRoot)) {
        throw new HttpError(404, "Managed worktree not found");
      }
      return target;
    }
    throw new HttpError(404, "Managed worktree not found");
  }

  async managedWorktrees(workspaceId: string): Promise<ManagedWorktree[]> {
    const workspace = this.room.workspace(workspaceId);
    const primary = workspace.projects?.[0]?.repoRoot ?? workspace.repoRoot;
    const projects = workspace.projects ?? [{ repoRoot: workspace.repoRoot, defaultBranch: workspace.defaultBranch }];
    try {
      const groups = await Promise.allSettled(projects.map(async (project) => {
        const projectWorkspace = this.projectWorkspace(workspace, project.repoRoot);
        const [targets, defaultHead] = await Promise.all([ownedWorktrees(project.repoRoot, this.dataDir), registeredDefaultHead(projectWorkspace)]);
        return Promise.all(targets.map(async (target): Promise<ManagedWorktree | undefined> => {
          const room = this.store.getRoom(target.roomId);
          if (room && (room.workspaceId !== workspaceId || (room.projectRoot ?? primary) !== project.repoRoot)) return;
          const canClean = this.cleanableWorktree(target, room);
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

  async pruneWorktrees(workspaceId: string): Promise<WorktreePruneResult> {
    const result: WorktreePruneResult = { removed: [], skipped: [] };
    for (const target of await this.managedWorktrees(workspaceId)) {
      if (!target.canPrune) {
        result.skipped.push({ id: target.id, reason: target.category ?? "unavailable" });
        continue;
      }
      try {
        await this.removeManagedWorktree(workspaceId, target.id, target.head, false, true);
        result.removed.push(target.id);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404 && error.status !== 409) throw error;
        result.skipped.push({ id: target.id, reason: error.message });
      }
    }
    return result;
  }

  async removeManagedWorktree(workspaceId: string, id: string, expectedHead: string, confirmDirty: boolean, requireMerged = false) {
    const workspace = this.room.workspace(workspaceId);
    let target: OwnedWorktree | undefined;
    let maintaining = false;
    try {
      target = await this.lookupWorktree(workspaceId, id);
      if (target.head !== expectedHead) conflict("Task worktree HEAD changed");
      const room = this.store.getRoom(target.roomId);
      if (!this.cleanableWorktree(target, room) || this.delivering.has(workspaceId)) conflict("Worktree is active or can still be resumed");
      this.maintenance.add(target.roomId);
      maintaining = true;
      await this.turns.retirePool((key) => key.roomId === target!.roomId);
      const current = this.store.getRoom(target.roomId);
      if (current?.taskState.ownedProcessIds?.some(processTreeIsAlive)) {
        conflict("Room processes still need verification");
      }
      const project = this.projectWorkspace(workspace, target.repoRoot);
      if (requireMerged) {
        const defaultHead = await registeredDefaultHead(project);
        if (!defaultHead || !await isGitAncestor(target.repoRoot, target.head, defaultHead)) {
          conflict("The task tip is not reachable from the default branch");
        }
      }
      const result = await cleanOwnedWorktree(target.repoRoot, this.dataDir, target, expectedHead, confirmDirty);
      if (current && current.taskState.worktreePath === target.path) this.room.change(current, current.status, { worktreePath: undefined });
      return result;
    } catch (error) {
      if (error instanceof GitConflictError || error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      if (maintaining) this.room.releaseMaintenance(target!.roomId);
    }
  }

  async openWorkspace(workspaceId: string, worktreeId?: string) {
    const workspace = this.room.workspace(workspaceId);
    try {
      const target = worktreeId ? await this.lookupWorktree(workspaceId, worktreeId) : undefined;
      if (target && this.maintenance.has(target.roomId)) conflict("Worktree is waiting for Git maintenance");
      const path = target?.path ?? (await inspectRepository(workspace.repoRoot)).repoRoot;
      if (!worktreeId && path !== workspace.repoRoot) conflict("Registered repository root changed");
      await openWorkspacePath(path, workspace.settings?.opener);
      return { opened: true, path };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error instanceof GitConflictError) conflict(error.message);
      throw new HttpError(409, "Could not open the verified workspace using its selected opener");
    }
  }

  async fileRoot(roomId: string, source: RoomFileSource, projectRoot?: string): Promise<string> {
    const room = this.room.getRoom(roomId);
    const workspace = this.room.workspace(room.workspaceId);
    const project = projectRoot ? workspace.projects?.find(({ repoRoot }) => repoRoot === projectRoot) : this.room.project(room);
    if (!project) throw new HttpError(400, "File project is not a member of this workspace");
    if (source === "repo") return project.repoRoot;
    const { worktreePath, taskBranch } = room.taskState;
    if (!worktreePath || !taskBranch) throw new HttpError(404, "Room has no task worktree");
    try {
      const root = await roomTaskFileRoot(this.room.project(room).repoRoot, this.dataDir, roomId, worktreePath, taskBranch);
      const current = this.room.getRoom(roomId);
      if (current.workspaceId !== room.workspaceId || current.taskState.worktreePath !== worktreePath || current.taskState.taskBranch !== taskBranch) {
        throw new HttpError(409, "Room task root changed during verification");
      }
      return root;
    } catch (error) {
      if (error instanceof GitConflictError) throw new HttpError(403, error.message);
      throw error;
    }
  }

  private diffFailure(error: unknown): never {
    if (error instanceof DiffSourceError) throw new HttpError(400, error.message);
    if (error instanceof GitConflictError) conflict(error.message);
    conflict(errorMessage(error));
  }

  async listBranches(workspaceId: string, projectRoot?: string): Promise<LocalBranches> {
    const workspace = this.room.workspace(workspaceId);
    const project = projectRoot ? workspace.projects?.find(({ repoRoot }) => repoRoot === projectRoot) : workspace.projects?.[0];
    if (!project) throw new HttpError(400, "Branch project is not a member of this workspace");
    try {
      return { defaultBranch: project.defaultBranch, ...await listLocalBranches(project.repoRoot) };
    } catch (error) {
      this.diffFailure(error);
    }
  }

  async inspectDiff(roomId: string, source: DiffSourceKind, ref?: string, projectRoot?: string): Promise<DiffSourceResult> {
    const room = this.room.getRoom(roomId);
    const workspace = this.room.workspace(room.workspaceId);
    const project = projectRoot ? workspace.projects?.find(({ repoRoot }) => repoRoot === projectRoot) : this.room.project(room);
    if (!project) throw new HttpError(400, "Diff project is not a member of this workspace");
    try {
      if (source === "task") {
        const { worktreePath, baseCommitSha } = room.taskState;
        if (!worktreePath || !baseCommitSha) throw new HttpError(404, "Room has no task worktree");
        const root = await this.fileRoot(roomId, "task");
        const change = await this.reviewDiff(room, root, baseCommitSha);
        return { source, base: baseCommitSha, target: "worktree", ...change, reviewable: true };
      }
      if (source === "working_tree") return await inspectDiffSource(project.repoRoot, { source });
      if (source === "branch") {
        if (!ref) throw new HttpError(400, "Choose a local branch to compare");
        return await inspectDiffSource(project.repoRoot, { source, ref, baseRef: project.defaultBranch });
      }
      throw new HttpError(400, "Invalid diff source");
    } catch (error) {
      if (error instanceof HttpError) throw error;
      this.diffFailure(error);
    }
  }

  async resetTask(roomId: string): Promise<RoomRecord> {
    const room = this.room.getRoom(roomId);
    this.room.available(room);
    if (this.room.job(roomId)) conflict("Stop active room turns before resetting the task");
    this.maintenance.add(roomId);
    try {
      await this.turns.retirePool((key) => key.roomId === roomId);
      const current = this.room.getRoom(roomId);
      const { worktreePath, baseCommitSha, finalCommitSha, team } = current.taskState;
      if (current.taskState.ownedProcessIds?.some(processTreeIsAlive)) conflict("Room processes still need verification");
      if (worktreePath && await worktreeExists(worktreePath)) {
        try {
          const root = await this.fileRoot(roomId, "task");
          await checkNoGitOperation(root);
          const [dirty, head] = await Promise.all([worktreeHasUnprotectedChanges(root, { includeIgnored: false }), currentHead(root)]);
          if (dirty || head !== (finalCommitSha ?? baseCommitSha)) {
            conflict("The task worktree has undelivered changes. Deliver or save these changes before resetting the task.");
          }
          const workspace = this.taskWorkspace(current);
          if (head !== baseCommitSha && (current.taskState.separateTaskPath || root === join(await realpath(this.dataDir), "worktrees", roomId))) {
            const defaultHead = await registeredDefaultHead(workspace);
            if (!defaultHead || !await isGitAncestor(workspace.repoRoot, head, defaultHead)) {
              conflict("The task worktree has undelivered commits. Deliver them before resetting the task.");
            }
          }
        } catch (error) {
          if (await worktreeExists(worktreePath)) throw error;
        }
      }
      const reset = this.room.resetState(current, {
        proposalsClearedThrough: this.store.roomEventCursor(current.id), separateTaskPath: current.taskState.separateTaskPath,
        roomId, mandateEpoch: current.taskState.mandateEpoch + 1, team, inboxGroup: "idle",
      });
      this.room.emit(roomId, "diff.updated", { files: [], stat: "", patch: "" });
      return reset;
    } catch (error) {
      if (error instanceof GitConflictError || error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      this.room.releaseMaintenance(roomId);
    }
  }

  checkpoints(roomId: string): TaskCheckpoint[] {
    const room = this.room.getRoom(roomId);
    if (!room.taskState.worktreePath || !room.taskState.taskBranch) return [];
    return this.store.listRoomEventsByKind(roomId, "checkpoint.created").flatMap((event) => {
      const checkpoint = this.boundCheckpoint(room, event);
      return checkpoint ? [{
        id: event.id, eventId: event.id, roleId: event.actorId, createdAt: event.createdAt,
        snapshot: checkpoint.snapshot, taskBranch: checkpoint.taskBranch, summary: event.contentText ?? "",
      }] : [];
    });
  }

  private boundCheckpoint(room: RoomRecord, event: RoomEvent | undefined): RecordedCheckpoint | undefined {
    if (event?.roomId !== room.id || event.kind !== "checkpoint.created") return;
    const checkpoint = event.payload as RecordedCheckpoint;
    if (checkpoint.worktreePath === room.taskState.worktreePath && checkpoint.taskBranch === room.taskState.taskBranch) return checkpoint;
  }

  async restoreCheckpoint(roomId: string, id: number): Promise<RoomRecord> {
    const room = this.room.getRoom(roomId);
    this.room.available(room);
    if (this.room.job(roomId)) conflict("Stop active room turns before restoring a checkpoint");
    const checkpoint = this.boundCheckpoint(room, this.store.getEvent(room.workspaceId, id));
    if (!checkpoint || !room.taskState.baseCommitSha) throw new HttpError(404, "Checkpoint is not bound to the current task worktree");
    this.maintenance.add(roomId);
    try {
      await this.turns.retirePool((key) => key.roomId === roomId);
      const current = this.room.getRoom(roomId);
      if (current.taskState.ownedProcessIds?.some(processTreeIsAlive)) conflict("Room processes still need verification");
      const cwd = await this.fileRoot(roomId, "task");
      const expected = await snapshot(cwd);
      if (!await isGitAncestor(cwd, checkpoint.snapshot.head, expected.head)) conflict("The task branch no longer descends from the checkpoint");
      const target = { ...checkpoint.snapshot, head: expected.head };
      const currentDiff = await diff(cwd, room.taskState.baseCommitSha, target);
      await restore(cwd, target, expected, checkpoint.taskBranch);
      const updated = equalSnapshot(expected, target) ? current : this.room.change(current, "paused", {
        finalCommitSha: undefined, lastAuditedTreeSha: undefined, lastTestCommand: undefined, lastTestExitCode: undefined,
        turnSnapshot: undefined, stoppedSnapshot: undefined, lastShadowTreeSha: undefined, pauseReason: "Checkpoint restored",
      }, { kind: "code_snapshot", actorType: "human", actorId: "operator", contentText: "Checkpoint restored", payload: { checkpointId: id } });
      this.room.emit(roomId, "diff.updated", currentDiff);
      return updated;
    } catch (error) {
      if (error instanceof GitConflictError || error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(404, "The checkpoint worktree is missing");
      throw error;
    } finally {
      this.room.releaseMaintenance(roomId);
    }
  }

  async checkRemediationHistory(room: RoomRecord, base: string, head: string): Promise<void> {
    if (base === head) return;
    const cwd = await this.fileRoot(room.id, "task");
    if (!await isGitAncestor(cwd, base, head)) throw new GitConflictError("整改提交必须沿原任务分支向前推进。");
    await checkProtectedCommitRange(cwd, base, head);
  }

  async recordCheckpoint(job: Job, roleId: string, text: string, before: GitSnapshot, after: GitSnapshot): Promise<void> {
    const room = this.room.current(job);
    if (before.head !== after.head) {
      if (!room.taskState.organization?.diffReview) throw new GitConflictError("Task HEAD changed during the writer turn");
      await this.checkRemediationHistory(room, before.head, after.head);
      this.room.current(job);
    }
    if (equalSnapshot(before, after)) return;
    const summary = text.trim().split(/\r?\n/u, 1)[0]!.slice(0, 160) || "Writer checkpoint";
    await this.persistCheckpoint(room, roleId, summary, before, after, job.epoch, () => this.room.current(job));
  }

  async captureStoppedCheckpoint(room: RoomRecord, roleId: string, after: GitSnapshot, epoch: number): Promise<void> {
    const before = room.taskState.turnSnapshot;
    if (!before || !room.taskState.worktreePath || !room.taskState.taskBranch || before.head !== after.head || equalSnapshot(before, after)) return;
    const newest = this.store.listRoomEventsByKind(room.id, "checkpoint.created")[0];
    const prior = newest?.mandateEpoch === epoch && this.boundCheckpoint(room, newest);
    if (prior && equalSnapshot(prior.before, before) && equalSnapshot(prior.snapshot, after)) return;
    await this.persistCheckpoint(room, roleId, "Stopped writer checkpoint", before, after, epoch, () => this.room.getRoom(room.id));
  }

  private async persistCheckpoint(room: RoomRecord, roleId: string, summary: string, before: GitSnapshot, after: GitSnapshot,
    mandateEpoch: number, current: () => RoomRecord): Promise<void> {
    const refId = room.id + "/" + randomUUID();
    const worktreePath = room.taskState.worktreePath!;
    const payload: RecordedCheckpoint = { worktreePath, taskBranch: room.taskState.taskBranch!, snapshot: after, before };
    await updateCheckpointRefs(worktreePath, refId, after);
    try {
      this.room.append(current(), { kind: "checkpoint.created", actorType: "agent", actorId: roleId, contentText: summary, mandateEpoch, payload });
    } catch (error) {
      await updateCheckpointRefs(this.room.project(room).repoRoot, refId, after, true).catch(() => undefined);
      throw error;
    }
  }

  async revertTurn(roomId: string, expected: GitSnapshot): Promise<RoomRecord> {
    const room = this.room.getRoom(roomId);
    this.room.available(room);
    if (this.room.job(roomId)) conflict("Stop the current turn before reverting");
    const { worktreePath, taskBranch, turnSnapshot, stoppedSnapshot } = room.taskState;
    if (room.status !== "paused" || !worktreePath || !turnSnapshot || !stoppedSnapshot || !equalSnapshot(stoppedSnapshot, expected)) {
      conflict("The selected stopped snapshot is no longer current");
    }
    this.maintenance.add(roomId);
    try {
      await restore(worktreePath, turnSnapshot, expected, taskBranch);
      const state = this.room.getRoom(roomId);
      this.room.emit(roomId, "diff.updated", await diff(worktreePath, state.taskState.baseCommitSha!));
      return this.room.change(state, "paused", {
        stoppedSnapshot: turnSnapshot, pauseReason: "Turn restored", lastAuditedTreeSha: undefined,
        lastTestCommand: undefined, lastTestExitCode: undefined,
      }, system("code_snapshot", "Worktree and index restored", turnSnapshot));
    } catch (error) {
      if (error instanceof GitConflictError) return conflict(error.message);
      throw error;
    } finally {
      this.room.releaseMaintenance(roomId);
    }
  }

  private async initializeTaskWorktree(job: Job, workspace: WorkspaceRecord,
    created: Awaited<ReturnType<typeof prepareRoomTaskWorktree>>): Promise<RoomRecord> {
    const location = taskLocation(created);
    if (!job.setupRequested) return this.room.change(this.room.current(job), "coding", location);

    const paths = workspace.settings?.symlinkFiles ?? [];
    const setupCommand = workspace.settings?.setupCommand;
    const signal = job.controller.signal;
    if (!created.reused) {
      try {
        await protectWorkspacePaths(created.worktreePath, paths);
      } catch {
        job.protectionFailed = true;
        throw new WorkspaceProvisioningError();
      }
    }
    this.room.change(this.room.current(job), "coding", { ...location, setup: { status: "running" } });
    try {
      const room = this.room.current(job);
      const source = room.taskState.organization?.target?.createdFrom ? this.room.project(room).repoRoot : workspace.repoRoot;
      await copyProtectedWorkspaceFiles(source, created.worktreePath, paths, signal, created.reused);
    } catch (error) {
      if (signal.aborted && !(error instanceof WorktreeProtectionError)) throw error;
      job.protectionFailed = true;
      throw new WorkspaceProvisioningError();
    }

    let setup: WorktreeSetup;
    try {
      setup = await runWorkspaceSetup(this.turns, job, created.worktreePath, setupCommand);
    } catch (error) {
      if (!signal.aborted && error instanceof ProcessExitUnconfirmedError) {
        this.room.change(this.room.current(job), "coding", { setup: { status: "failed", detail: "Workspace initialization process did not exit" } });
      }
      throw error;
    }
    const room = this.room.change(this.room.current(job), "coding", { setup });
    if (setup.status === "failed") throw new Error(setup.detail);
    return room;
  }

  async ensureTaskWorktree(job: Job): Promise<RoomRecord> {
    const room = this.room.current(job);
    await this.validateTaskTarget(room);
    this.room.current(job);
    const workspace = this.taskWorkspace(room);
    const { worktreePath, taskBranch } = room.taskState;
    if (worktreePath && taskBranch) {
      await roomTaskFileRoot(workspace.repoRoot, this.dataDir, room.id, worktreePath, taskBranch);
      return this.room.current(job);
    }
    const paths = workspace.settings?.symlinkFiles ?? [];
    job.setupRequested = !!(paths.length || workspace.settings?.setupCommand);
    const created = await prepareRoomTaskWorktree(workspace, this.dataDir, room.id, job.epoch, paths,
      () => this.room.current(job), room.taskState.organization?.target?.head, room.taskState.separateTaskPath);
    job.created = created;
    return this.initializeTaskWorktree(job, workspace, created);
  }

  private reportMissingWorktree(room: RoomRecord, worktreePath: string) {
    if (!this.store.listRoomEventsByKind(room.id, "worktree_missing").some(({ payload }) =>
      (payload as { worktreePath?: string } | undefined)?.worktreePath === worktreePath)) {
      this.room.append(room, system("worktree_missing", "任务工作树已不存在。可解绑工作树并开始新任务。", { worktreePath }));
    }
  }

  async checkTaskWorktree(job: Job) {
    const { worktreePath } = this.room.current(job).taskState;
    if (worktreePath && !await worktreeExists(worktreePath)) this.reportMissingWorktree(this.room.current(job), worktreePath);
  }

  async scene(room: RoomRecord): Promise<ExperimentScene> {
    const { worktreePath } = room.taskState;
    await this.validateTaskTarget(room);
    const { repoRoot } = this.taskWorkspace(room);
    const current = await this.taskSnapshot(worktreePath);
    if (current) return { repoRoot, head: current.head, tree: current.worktreeTree };
    if (worktreePath) this.reportMissingWorktree(room, worktreePath);
    return { repoRoot, head: room.taskState.organization?.target?.head ?? await currentHead(repoRoot) };
  }
}
