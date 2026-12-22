import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { type OrganizationState, type DiffReviewVersion, type DiffSourceKind, type DiffSourceResult, type GitSnapshot,
  type LocalBranches, type ManagedWorktree, type RoomFileSource, type TaskCheckpoint, type TaskState,
  type WorktreePruneResult, type WorktreeSetup } from "@myharness/shared";
import { checkNoGitOperation, checkProtectedCommitRange, copyProtectedWorkspaceFiles, createTaskWorktree, currentHead, diff, equalSnapshot, GitConflictError,
  protectWorkspacePaths, removeRoomWorktrees, restore, roomTaskFileRoot, snapshot, updateCheckpointRefs, worktreeHasUnprotectedChanges } from "../git/git-guard.js";
import { DiffSourceError, inspectDiffSource, listLocalBranches } from "../git/diff-sources.js";
import { WorktreeProtectionError } from "../git/worktree-environment.js";
import { isGitAncestor, mergeDelivery, openWorkspacePath, prepareRoomTaskWorktree, registeredDefaultHead, removeRoomRefs,
  type DeliveryHeads } from "../git/delivery.js";
import { processTreeIsAlive, ProcessExitUnconfirmedError } from "../process/process-supervisor.js";
import type { RoomEvent, RoomRecord, Store, WorkspaceRecord } from "../storage/store.js";
import { HttpError } from "../errors.js";
import { conflict, errorMessage, system, type RoomStateOperations } from "./room-state.js";
import { branchBases as listBranchBases, createTarget as createBranchTarget, deliveryPreflight as buildDeliveryPreflight,
  deliveryTask, deliveryWorkspace, newTarget as createNewTarget, prepareDeliveryTarget, proposalTargets as selectProposalTargets,
  validateTaskTarget as verifyTaskTarget, type DeliveryTargetContext } from "./delivery-targets.js";
import { cleanableWorktree, cleanManagedWorktree, listManagedWorktrees, lookupWorktree, resolveWorkspaceOpenPath,
  type WorktreeContext } from "./managed-worktrees.js";
import type { RoomCommandQueue } from "./room-queue.js";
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
  readonly queue: RoomCommandQueue;
  closing(): boolean;
  resetState(room: RoomRecord, state: TaskState): RoomRecord;
}

export class DeliveryService {
  private readonly delivering = new Set<string>();
  private readonly targetContext: DeliveryTargetContext;
  private readonly worktreeContext: WorktreeContext;

  constructor(private readonly store: Store, private readonly dataDir: string,
    private readonly turns: Pick<TurnRunner, "retirePool" | "execute">,
    private readonly maintenance: Pick<Set<string>, "add" | "has">, private readonly room: DeliveryContext) {
    this.targetContext = { store: store.roomEvents, dataDir, room };
    this.worktreeContext = { store: store.rooms, dataDir, room, maintenance };
  }

  private admitRoom<T>(roomId: string, admit: (room: RoomRecord) => T, delivering?: (result: T) => string | undefined): Promise<T> {
    return this.room.queue.run(roomId, () => {
      const room = this.room.getRoom(roomId);
      this.room.available(room);
      const result = admit(room);
      const deliveringId = delivering?.(result);
      this.maintenance.add(roomId);
      if (deliveringId) this.delivering.add(deliveringId);
      return result;
    });
  }

  taskWorkspace(room: RoomRecord): WorkspaceRecord {
    const workspace = this.room.projectWorkspace(room);
    const target = room.taskState.organization?.target;
    return target ? { ...workspace, ...target } : workspace;
  }

  async branchBases(room: RoomRecord) {
    return listBranchBases(room, this.room);
  }

  async newTarget(room: RoomRecord, name: string, from: string, head: string) {
    return createNewTarget(room, name, from, head, this.targetContext);
  }

  async createTarget(job: Job, target: NonNullable<OrganizationState["target"]>) {
    return createBranchTarget(job, target, this.targetContext);
  }

  async proposalTargets(room: RoomRecord, requested: string | undefined, hints: string) {
    return selectProposalTargets(room, requested, hints, this.room);
  }

  async validateTaskTarget(room: RoomRecord, target = room.taskState.organization?.target): Promise<void> {
    return verifyTaskTarget(room, target, this.room);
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

  async deliveryPreflight(roomId: string) {
    return buildDeliveryPreflight(roomId, this.targetContext);
  }

  async changeDeliveryTarget(roomId: string, input: DeliveryHeads & {branch:string;expectedBranch:string}) {
    const room = await this.admitRoom(roomId, room => {
      if (room.archivedAt != null || this.room.job(roomId) || room.status !== "idle" ||
          this.delivering.has(room.workspaceId)) conflict("请等待当前操作结束后再调整交付目标。");
      return room;
    }, room => room.workspaceId);
    try {
      const { target, preview, next, branch } = await prepareDeliveryTarget(room, input, this.targetContext);
      await this.room.queue.run(roomId, () => this.room.change(this.room.getRoom(roomId), "idle", { deliveryTarget: target },
        system("work_progress","交付目标已调整为 "+branch+"，尚未合入。",{
          stage:"retargeted",taskSourceEventId:target.sourceEventId,previousBranch:input.expectedBranch,
          branch,head:preview.baseHead,commit:next.taskHead,
        })));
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
    const { room, workspace } = await this.admitRoom(roomId, room => {
      const workspace = this.taskWorkspace(room);
      if (this.room.job(roomId) || room.status !== "idle" || this.delivering.has(workspace.id)) conflict("Room or workspace is busy");
      return { room, workspace };
    }, ({ workspace }) => workspace.id);
    try {
      const task = deliveryTask(room);
      if (room.taskState.deliveryTarget?.version !== heads.expectedTargetVersion)
        conflict("交付目标已更改，旧确认已失效，请重新预检。");
      if (heads.expectedTargetVersion && heads.expectedDefaultHead !== room.taskState.baseCommitSha)
        conflict("校正后的目标已偏离验收起点，请重新验证。");
      await this.turns.retirePool((key) => key.roomId === roomId);
      if (this.room.getRoom(roomId).taskState.ownedProcessIds?.some(processTreeIsAlive)) conflict("Room processes still need verification");
      const result = await mergeDelivery(await deliveryWorkspace(room, this.targetContext), task, heads);
      await this.room.queue.run(roomId, () => this.room.change(this.room.getRoom(roomId), "idle", { deliveredTaskSha: task.finalCommitSha }));
      return result;
    } catch (error) {
      if (error instanceof GitConflictError || error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      this.delivering.delete(workspace.id);
      this.room.releaseMaintenance(roomId);
    }
  }

  async managedWorktrees(workspaceId: string): Promise<ManagedWorktree[]> {
    return listManagedWorktrees(workspaceId, this.worktreeContext);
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
    let maintainingRoomId: string | undefined;
    try {
      const target = await lookupWorktree(workspaceId, id, this.worktreeContext);
      if (target.head !== expectedHead) conflict("Task worktree HEAD changed");
      const roomId = target.roomId;
      const path = target.path;
      await this.room.queue.run(roomId, () => {
        const room = this.store.rooms.getRoom(roomId);
        if (!cleanableWorktree(target, room, this.worktreeContext) || this.delivering.has(workspaceId))
          conflict("Worktree is active or can still be resumed");
        this.maintenance.add(roomId);
      });
      maintainingRoomId = roomId;
      await this.turns.retirePool((key) => key.roomId === roomId);
      const current = this.store.rooms.getRoom(roomId);
      if (current?.taskState.ownedProcessIds?.some(processTreeIsAlive)) {
        conflict("Room processes still need verification");
      }
      const result = await cleanManagedWorktree(workspace, target, expectedHead, confirmDirty, requireMerged, this.worktreeContext);
      await this.room.queue.run(roomId, () => {
        const latest = this.store.rooms.getRoom(roomId);
        if (latest?.taskState.worktreePath === path) this.room.change(latest, latest.status, { worktreePath: undefined });
      });
      return result;
    } catch (error) {
      if (error instanceof GitConflictError || error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      if (maintainingRoomId) this.room.releaseMaintenance(maintainingRoomId);
    }
  }

  async openWorkspace(workspaceId: string, worktreeId?: string) {
    const workspace = this.room.workspace(workspaceId);
    try {
      const path = await resolveWorkspaceOpenPath(workspace, worktreeId, this.worktreeContext);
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
    if (!project.defaultBranch) return { defaultBranch: "", branches: [] };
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
    if (!project.defaultBranch && source !== "task") conflict("普通文件夹没有 Git 差异。");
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
    await this.admitRoom(roomId, room => {
      if (this.room.job(roomId)) conflict("Stop active room turns before resetting the task");
      return room;
    });
    try {
      await this.turns.retirePool((key) => key.roomId === roomId);
      const current = this.room.getRoom(roomId);
      const { worktreePath, baseCommitSha, finalCommitSha } = current.taskState;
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
      const reset = await this.room.queue.run(roomId, () => {
        const latest = this.room.getRoom(roomId);
        return this.room.resetState(latest, {
          proposalsClearedThrough: this.store.roomEvents.roomEventCursor(latest.id), separateTaskPath: latest.taskState.separateTaskPath,
          roomId, mandateEpoch: latest.taskState.mandateEpoch + 1, team: latest.taskState.team, inboxGroup: "idle",
        });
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
    return this.store.roomEvents.listRoomEventsByKind(roomId, "checkpoint.created").flatMap((event) => {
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
    const { checkpoint, baseCommitSha } = await this.admitRoom(roomId, room => {
      if (this.room.job(roomId)) conflict("Stop active room turns before restoring a checkpoint");
      const checkpoint = this.boundCheckpoint(room, this.store.roomEvents.getEvent(room.workspaceId, id));
      const { baseCommitSha } = room.taskState;
      if (!checkpoint || !baseCommitSha) throw new HttpError(404, "Checkpoint is not bound to the current task worktree");
      return { checkpoint, baseCommitSha };
    });
    try {
      await this.turns.retirePool((key) => key.roomId === roomId);
      const current = this.room.getRoom(roomId);
      if (current.taskState.ownedProcessIds?.some(processTreeIsAlive)) conflict("Room processes still need verification");
      const cwd = await this.fileRoot(roomId, "task");
      const expected = await snapshot(cwd);
      if (!await isGitAncestor(cwd, checkpoint.snapshot.head, expected.head)) conflict("The task branch no longer descends from the checkpoint");
      const target = { ...checkpoint.snapshot, head: expected.head };
      const currentDiff = await diff(cwd, baseCommitSha, target);
      await restore(cwd, target, expected, checkpoint.taskBranch);
      const updated = equalSnapshot(expected, target) ? current : await this.room.queue.run(roomId, () => {
        const latest = this.room.getRoom(roomId);
        return this.room.change(latest, "paused", {
          finalCommitSha: undefined, lastAuditedTreeSha: undefined, lastTestCommand: undefined, lastTestExitCode: undefined,
          turnSnapshot: undefined, stoppedSnapshot: undefined, lastShadowTreeSha: undefined, pauseReason: "Checkpoint restored",
        }, { kind: "code_snapshot", actorType: "human", actorId: "operator", contentText: "Checkpoint restored", payload: { checkpointId: id } });
      });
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
    const newest = this.store.roomEvents.listRoomEventsByKind(room.id, "checkpoint.created")[0];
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
    const { worktreePath, taskBranch, turnSnapshot } = await this.admitRoom(roomId, room => {
      if (this.room.job(roomId)) conflict("Stop the current turn before reverting");
      const { worktreePath, taskBranch, turnSnapshot, stoppedSnapshot } = room.taskState;
      if (room.status !== "paused" || !worktreePath || !turnSnapshot || !stoppedSnapshot || !equalSnapshot(stoppedSnapshot, expected)) {
        conflict("The selected stopped snapshot is no longer current");
      }
      return { worktreePath, taskBranch, turnSnapshot };
    });
    try {
      await restore(worktreePath, turnSnapshot, expected, taskBranch);
      const state = this.room.getRoom(roomId);
      this.room.emit(roomId, "diff.updated", await diff(worktreePath, state.taskState.baseCommitSha!));
      return await this.room.queue.run(roomId, () => {
        const latest = this.room.getRoom(roomId);
        return this.room.change(latest, "paused", {
          stoppedSnapshot: turnSnapshot, pauseReason: "Turn restored", lastAuditedTreeSha: undefined,
          lastTestCommand: undefined, lastTestExitCode: undefined,
        }, system("code_snapshot", "Worktree and index restored", turnSnapshot));
      });
    } catch (error) {
      if (error instanceof GitConflictError) return conflict(error.message);
      throw error;
    } finally {
      this.room.releaseMaintenance(roomId);
    }
  }

  private changeCodingTask(job: Job, patch: Partial<TaskState>): Promise<RoomRecord> {
    return this.room.queue.run(job.roomId, () => this.room.change(this.room.current(job), "coding", patch));
  }

  private async initializeTaskWorktree(job: Job, workspace: WorkspaceRecord,
    created: Awaited<ReturnType<typeof prepareRoomTaskWorktree>>): Promise<RoomRecord> {
    const location = taskLocation(created);
    if (!job.setupRequested) return this.changeCodingTask(job, location);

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
    await this.changeCodingTask(job, { ...location, setup: { status: "running" } });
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
        await this.changeCodingTask(job, { setup: { status: "failed", detail: "Workspace initialization process did not exit" } });
      }
      throw error;
    }
    const room = await this.changeCodingTask(job, { setup });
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
    if (!this.store.roomEvents.listRoomEventsByKind(room.id, "worktree_missing").some(({ payload }) =>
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
