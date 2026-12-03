import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { heldWriterTarget, type CommandSpec, type DiffSourceKind, type DiffSourceResult, type GitSnapshot,
  type LocalBranches, type ManagedWorktree, type RoleProfile, type RoomFileSource, type TaskCheckpoint, type TaskState,
  type WorktreePruneResult, type WorktreeSetup } from "@myharness/shared";
import { commitAudited, copyProtectedWorkspaceFiles, createExperimentWorktree, createTaskWorktree, currentHead, diff, GitConflictError,
  inspectRepository, protectWorkspacePaths, removeRoomWorktrees, restore, roomTaskFileRoot, snapshot, updateCheckpointRefs, worktreeHasUnprotectedChanges } from "../git/git-guard.js";
import { DiffSourceError, inspectDiffSource, listLocalBranches } from "../git/diff-sources.js";
import { WorktreeProtectionError } from "../git/worktree-environment.js";
import { cleanOwnedWorktree, deliveryPreflight, isGitAncestor, mergeDelivery, openWorkspacePath, ownedWorktrees, registeredDefaultHead,
  type DeliveryHeads, type OwnedWorktree } from "../git/delivery.js";
import { processTreeIsAlive, ProcessExitUnconfirmedError, type runCommand } from "../process/process-supervisor.js";
import type { RoomEvent, RoomRecord, Store, WorkspaceRecord } from "../storage/store.js";
import { HttpError } from "./inputs.js";
import { prepareAutonomousExperiment } from "./experiment-policy.js";
import { workspaceSetupCommand } from "./workspace-setup.js";
import { conflict, errorMessage, pendingPlan, system, type RoomStateOperations } from "./room-state.js";
import type { Job, TurnRunner } from "./turn-runner.js";

export interface ExperimentScene {
  repoRoot: string;
  head: string;
  tree?: string;
}

interface ReadonlyCopy {
  scene: ExperimentScene;
  ready: ReturnType<typeof createExperimentWorktree>;
  users: number;
  retired: boolean;
}

interface RecordedCheckpoint {
  taskBranch: string;
  worktreePath: string;
  snapshot: GitSnapshot;
  before: GitSnapshot;
}

const auditRounds = 5;
const sameSnapshot = (left: GitSnapshot, right: GitSnapshot) =>
  left.head === right.head && left.worktreeTree === right.worktreeTree && left.indexTree === right.indexTree;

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
  runHandoffs(job: Job, readonly?: boolean): Promise<boolean>;
  queueControllerHandoff(job: Job, from: RoleProfile, target: RoleProfile, summary: string, round?: number): void;
}

export class DeliveryService {
  private readonly delivering = new Set<string>();
  private readonly readonlyCopies = new Map<string, ReadonlyCopy>();

  constructor(private readonly store: Store, private readonly dataDir: string,
    private readonly turns: Pick<TurnRunner, "retirePool" | "execute" | "runRole">,
    private readonly maintenance: Set<string>, private readonly room: DeliveryContext) {}

  async taskDiff(room: RoomRecord) {
    const { worktreePath, baseCommitSha } = room.taskState;
    try {
      if (worktreePath && baseCommitSha && await worktreeExists(worktreePath)) return await diff(worktreePath, baseCommitSha);
    } catch (error) {
      return { error: errorMessage(error) };
    }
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
    await this.disposeReadonlyCopy(room.id);
    await removeRoomWorktrees(this.room.workspace(room.workspaceId).repoRoot, this.dataDir, room.id);
  }

  async close(): Promise<void> {
    await Promise.all([...this.readonlyCopies].filter(([, copy]) => copy.users === 0)
      .map(([roomId]) => this.disposeReadonlyCopy(roomId)));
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
      return await deliveryPreflight(this.room.workspace(room.workspaceId), this.deliveryTask(room));
    } catch (error) {
      if (error instanceof GitConflictError) conflict(error.message);
      throw error;
    }
  }

  async deliver(roomId: string, heads: DeliveryHeads) {
    const room = this.room.getRoom(roomId);
    const workspace = this.room.workspace(room.workspaceId);
    this.room.available(room);
    if (this.room.job(roomId) || room.status !== "idle" || this.delivering.has(workspace.id)) conflict("Room or workspace is busy");
    this.maintenance.add(roomId);
    this.delivering.add(workspace.id);
    try {
      const task = this.deliveryTask(room);
      await this.turns.retirePool((key) => key.roomId === roomId);
      if (this.room.getRoom(roomId).taskState.ownedProcessIds?.some(processTreeIsAlive)) conflict("Room processes still need verification");
      return await mergeDelivery(workspace, task, heads);
    } catch (error) {
      if (error instanceof GitConflictError || error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      this.delivering.delete(workspace.id);
      this.maintenance.delete(roomId);
    }
  }

  private cleanableWorktree(target: OwnedWorktree, room: RoomRecord | undefined): boolean {
    if (this.room.closing() || this.room.job(target.roomId) || this.maintenance.has(target.roomId)) return false;
    return !room || room.status === "idle" && !pendingPlan(room) &&
      (room.taskState.worktreePath !== target.path || !!room.taskState.finalCommitSha);
  }

  private async lookupWorktree(workspaceId: string, id: string): Promise<OwnedWorktree> {
    const workspace = this.room.workspace(workspaceId);
    if (!/^[a-z0-9_-]+-\d+$/iu.test(id)) throw new HttpError(400, "Invalid managed worktree ID");
    const [target] = await ownedWorktrees(workspace.repoRoot, this.dataDir, id);
    if (!target) throw new HttpError(404, "Managed worktree not found");
    const room = this.store.getRoom(target.roomId);
    if (room && room.workspaceId !== workspaceId) throw new HttpError(404, "Managed worktree not found");
    return target;
  }

  async managedWorktrees(workspaceId: string): Promise<ManagedWorktree[]> {
    const workspace = this.room.workspace(workspaceId);
    try {
      const [targets, defaultHead] = await Promise.all([ownedWorktrees(workspace.repoRoot, this.dataDir), registeredDefaultHead(workspace)]);
      const verified = await Promise.all(targets.map(async (target): Promise<ManagedWorktree | undefined> => {
        const room = this.store.getRoom(target.roomId);
        if (room && room.workspaceId !== workspaceId) return;
        const canClean = this.cleanableWorktree(target, room);
        const category = !canClean ? "active" : target.dirty ? "dirty" :
          !defaultHead || !await isGitAncestor(workspace.repoRoot, target.head, defaultHead) ? "unmerged" :
          room?.taskState.finalCommitSha === target.head ? "merged" : "idle";
        return { ...target, roomTitle: room?.title, roomStatus: room?.status, canClean, category,
          canPrune: category === "merged" || category === "idle" };
      }));
      return verified.filter((target) => target !== undefined);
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
      if (current?.taskState.ownedProcessIds?.some(processTreeIsAlive) || current && current.status !== "idle") {
        conflict("Room processes still need verification");
      }
      if (requireMerged) {
        const defaultHead = await registeredDefaultHead(workspace);
        if (!defaultHead || !await isGitAncestor(workspace.repoRoot, target.head, defaultHead)) {
          conflict("The task tip is not reachable from the default branch");
        }
      }
      const result = await cleanOwnedWorktree(workspace.repoRoot, this.dataDir, target, expectedHead, confirmDirty);
      if (current && current.taskState.worktreePath === target.path) this.room.change(current, current.status, { worktreePath: undefined });
      return result;
    } catch (error) {
      if (error instanceof GitConflictError || error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      if (maintaining) this.maintenance.delete(target!.roomId);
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

  async fileRoot(roomId: string, source: RoomFileSource): Promise<string> {
    const room = this.room.getRoom(roomId);
    const workspace = this.room.workspace(room.workspaceId);
    if (source === "repo") return workspace.repoRoot;
    const { worktreePath, taskBranch } = room.taskState;
    if (!worktreePath || !taskBranch) throw new HttpError(404, "Room has no task worktree");
    try {
      const root = await roomTaskFileRoot(workspace.repoRoot, this.dataDir, roomId, worktreePath, taskBranch);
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

  async listBranches(workspaceId: string): Promise<LocalBranches> {
    const workspace = this.room.workspace(workspaceId);
    try {
      return { defaultBranch: workspace.defaultBranch, ...await listLocalBranches(workspace.repoRoot) };
    } catch (error) {
      this.diffFailure(error);
    }
  }

  async inspectDiff(roomId: string, source: DiffSourceKind, ref?: string): Promise<DiffSourceResult> {
    const room = this.room.getRoom(roomId);
    const workspace = this.room.workspace(room.workspaceId);
    try {
      if (source === "task") {
        const { worktreePath, baseCommitSha } = room.taskState;
        if (!worktreePath || !baseCommitSha) throw new HttpError(404, "Room has no task worktree");
        const root = await this.fileRoot(roomId, "task");
        return await inspectDiffSource(workspace.repoRoot, { source, task: { worktreePath: root, baseCommitSha } });
      }
      if (source === "working_tree") return await inspectDiffSource(workspace.repoRoot, { source });
      if (source === "branch") {
        if (!ref) throw new HttpError(400, "Choose a local branch to compare");
        return await inspectDiffSource(workspace.repoRoot, { source, ref, baseRef: workspace.defaultBranch });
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
      const { worktreePath, baseCommitSha, finalCommitSha, toolPolicy, leaderRoleId, leaderAutoApprove } = current.taskState;
      if (current.taskState.ownedProcessIds?.some(processTreeIsAlive)) conflict("Room processes still need verification");
      if (worktreePath && await worktreeExists(worktreePath)) {
        try {
          const root = await this.fileRoot(roomId, "task");
          const [dirty, head] = await Promise.all([worktreeHasUnprotectedChanges(root, { includeIgnored: false }), currentHead(root)]);
          if (dirty || head !== (finalCommitSha ?? baseCommitSha)) {
            conflict("The task worktree has undelivered changes. Deliver or save these changes before resetting the task.");
          }
        } catch (error) {
          if (await worktreeExists(worktreePath)) throw error;
        }
      }
      const reset = this.room.resetState(current, {
        roomId, mandateEpoch: current.taskState.mandateEpoch + 1, activePlanVersion: 0, activePlanSummary: "",
        consecutiveStallCount: 0, toolPolicy, leaderRoleId, leaderAutoApprove,
      });
      this.room.emit(roomId, "diff.updated", { files: [], stat: "", patch: "" });
      return reset;
    } catch (error) {
      if (error instanceof GitConflictError || error instanceof ProcessExitUnconfirmedError) conflict(error.message);
      throw error;
    } finally {
      this.maintenance.delete(roomId);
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
      const updated = sameSnapshot(expected, target) ? current : this.room.change(current, "paused", {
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
      this.maintenance.delete(roomId);
    }
  }

  private async recordCheckpoint(job: Job, roleId: string, text: string, before: GitSnapshot, after: GitSnapshot): Promise<void> {
    const room = this.room.current(job);
    if (before.head !== after.head) throw new GitConflictError("Task HEAD changed during the writer turn");
    if (sameSnapshot(before, after)) return;
    const summary = text.trim().split(/\r?\n/u, 1)[0]!.slice(0, 160) || "Writer checkpoint";
    await this.persistCheckpoint(room, roleId, summary, before, after, job.epoch, () => this.room.current(job));
  }

  async captureStoppedCheckpoint(room: RoomRecord, roleId: string, after: GitSnapshot, epoch: number): Promise<void> {
    const before = room.taskState.turnSnapshot;
    if (!before || !room.taskState.worktreePath || !room.taskState.taskBranch || before.head !== after.head || sameSnapshot(before, after)) return;
    const newest = this.store.listRoomEventsByKind(room.id, "checkpoint.created")[0];
    const prior = newest?.mandateEpoch === epoch && this.boundCheckpoint(room, newest);
    if (prior && sameSnapshot(prior.before, before) && sameSnapshot(prior.snapshot, after)) return;
    await this.persistCheckpoint(room, roleId, "Stopped writer checkpoint", before, after, epoch, () => this.room.getRoom(room.id));
  }

  private async persistCheckpoint(room: RoomRecord, roleId: string, summary: string, before: GitSnapshot, after: GitSnapshot,
    mandateEpoch: number, current: () => RoomRecord): Promise<void> {
    const refId = randomUUID();
    const worktreePath = room.taskState.worktreePath!;
    const payload: RecordedCheckpoint = { worktreePath, taskBranch: room.taskState.taskBranch!, snapshot: after, before };
    await updateCheckpointRefs(worktreePath, refId, after);
    try {
      this.room.append(current(), { kind: "checkpoint.created", actorType: "agent", actorId: roleId, contentText: summary, mandateEpoch, payload });
    } catch (error) {
      await updateCheckpointRefs(this.room.workspace(room.workspaceId).repoRoot, refId, after, true).catch(() => undefined);
      throw error;
    }
  }

  async revertTurn(roomId: string, expected: GitSnapshot): Promise<RoomRecord> {
    const room = this.room.getRoom(roomId);
    this.room.available(room);
    if (this.room.job(roomId)) conflict("Stop the current turn before reverting");
    const { worktreePath, taskBranch, turnSnapshot, stoppedSnapshot } = room.taskState;
    const heldWhileIdle = room.status === "idle" && !!heldWriterTarget(room);
    if ((room.status !== "paused" && !heldWhileIdle) || !worktreePath || !turnSnapshot || !stoppedSnapshot || !sameSnapshot(stoppedSnapshot, expected)) {
      conflict("The selected stopped snapshot is no longer current");
    }
    this.maintenance.add(roomId);
    try {
      await restore(worktreePath, turnSnapshot, expected, taskBranch);
      const state = this.room.getRoom(roomId);
      this.room.emit(roomId, "diff.updated", await diff(worktreePath, state.taskState.baseCommitSha!));
      return this.room.change(state, heldWhileIdle ? "idle" : "paused", {
        stoppedSnapshot: turnSnapshot, pauseReason: heldWhileIdle ? undefined : "Turn restored", lastAuditedTreeSha: undefined,
        lastTestCommand: undefined, lastTestExitCode: undefined,
      }, system("code_snapshot", "Worktree and index restored", turnSnapshot));
    } catch (error) {
      if (error instanceof GitConflictError) return conflict(error.message);
      throw error;
    } finally {
      this.maintenance.delete(roomId);
    }
  }

  private async disposeReadonlyCopy(roomId: string): Promise<void> {
    const copy = this.readonlyCopies.get(roomId);
    if (!copy) return;
    if (copy.users) conflict("The readonly worktree is still in use");
    await this.retireReadonlyCopy(roomId, await copy.ready);
    this.readonlyCopies.delete(roomId);
  }

  private async retireReadonlyCopy(roomId: string, worktree: Awaited<ReadonlyCopy["ready"]>): Promise<void> {
    await this.turns.retirePool((key) => key.roomId === roomId && key.cwd === worktree.path);
    await worktree.cleanup();
  }

  async acquireReadonlyCopy(roomId: string, scene: ExperimentScene) {
    let copy = this.readonlyCopies.get(roomId);
    if (!copy || copy.scene.repoRoot !== scene.repoRoot || copy.scene.head !== scene.head || copy.scene.tree !== scene.tree) {
      const previous = copy;
      if (previous) previous.retired = true;
      const ready = (async () => {
        if (previous && previous.users === 0) await this.retireReadonlyCopy(roomId, await previous.ready);
        const worktree = await createExperimentWorktree(scene.repoRoot, scene.head, scene.tree);
        try {
          return { ...worktree, path: await realpath(worktree.path) };
        } catch (error) {
          await worktree.cleanup();
          throw error;
        }
      })();
      copy = { scene, ready, users: 0, retired: false };
      this.readonlyCopies.set(roomId, copy);
    }
    const entry = copy;
    entry.users++;
    let worktree: Awaited<ReadonlyCopy["ready"]>;
    try {
      worktree = await entry.ready;
    } catch (error) {
      entry.users--;
      if (this.readonlyCopies.get(roomId) === entry) this.readonlyCopies.delete(roomId);
      throw error;
    }
    return {
      path: worktree.path,
      release: async () => {
        entry.users--;
        if (entry.retired && entry.users === 0) await this.retireReadonlyCopy(roomId, worktree);
      },
    };
  }

  private async initializeTaskWorktree(job: Job, workspace: WorkspaceRecord, created: NonNullable<Job["created"]>): Promise<RoomRecord> {
    const location = taskLocation(created);
    if (!job.setupRequested) return this.room.change(this.room.current(job), "coding", location);

    const paths = workspace.settings?.symlinkFiles ?? [];
    const setupCommand = workspace.settings?.setupCommand;
    const signal = job.controller.signal;
    try {
      await protectWorkspacePaths(created.worktreePath, paths);
    } catch {
      job.protectionFailed = true;
      throw new WorkspaceProvisioningError();
    }
    this.room.change(this.room.current(job), "coding", { ...location, setup: { status: "running" } });
    try {
      await copyProtectedWorkspaceFiles(workspace.repoRoot, created.worktreePath, paths, signal);
    } catch (error) {
      if (signal.aborted && !(error instanceof WorktreeProtectionError)) throw error;
      job.protectionFailed = true;
      throw new WorkspaceProvisioningError();
    }

    let setup: WorktreeSetup = { status: "passed" };
    if (setupCommand) {
      try {
        const result = await this.turns.execute(job, created.worktreePath, await workspaceSetupCommand(setupCommand));
        setup = result.timedOut ? { status: "failed", detail: "Workspace initialization timed out" }
          : result.code === 0 ? { status: "passed", exitCode: 0 }
          : { status: "failed", exitCode: result.code ?? undefined, detail: "Workspace initialization command failed" };
      } catch (error) {
        if (signal.aborted) throw error;
        setup = { status: "failed", detail: "Workspace initialization command could not run" };
        if (error instanceof ProcessExitUnconfirmedError) {
          this.room.change(this.room.current(job), "coding", { setup });
          throw error;
        }
      }
    }
    const room = this.room.change(this.room.current(job), "coding", { setup });
    if (setup.status === "failed") throw new Error(setup.detail);
    return room;
  }

  async ensureTaskWorktree(job: Job): Promise<RoomRecord> {
    let room = this.room.current(job);
    const workspace = this.room.workspace(room.workspaceId);
    if (!room.taskState.worktreePath) {
      job.setupRequested = !!(workspace.settings?.symlinkFiles?.length || workspace.settings?.setupCommand);
      const parent = join(this.dataDir, "worktrees");
      await mkdir(parent, { recursive: true });
      this.room.current(job);
      const name = room.id + "-" + job.epoch;
      job.created = await createTaskWorktree(workspace.repoRoot, join(parent, name), "feat/myharness-" + name);
      room = await this.initializeTaskWorktree(job, workspace, job.created);
    }
    return room;
  }

  async runWriter(job: Job, author: RoleProfile, auditor: RoleProfile, task: string,
    afterDelivery: "idle" | "discussing" = "idle", reviewTaskHead?: string): Promise<void> {
    let room = await this.ensureTaskWorktree(job);
    const workspace = this.room.workspace(room.workspaceId);
    const cwd = room.taskState.worktreePath!;
    const base = room.taskState.baseCommitSha!;
    let guidance = task;
    let previousIssue: string | undefined;
    let stalled = 0;
    for (let round = 1; round <= auditRounds; round++) {
      const before = await snapshot(cwd);
      room = this.room.current(job);
      if (round === 1 && reviewTaskHead && before.head !== reviewTaskHead) throw new GitConflictError("Task HEAD changed after inline review");
      this.room.change(room, "coding", {
        activeWriterRoleId: author.id, lastShadowTreeSha: before.worktreeTree, turnSnapshot: before,
        lastAuditedTreeSha: undefined, lastTestCommand: undefined, lastTestExitCode: undefined,
      }, system("code_snapshot", "Before writing turn", before));
      const written = await this.turns.runRole(job, author, cwd, "edit", guidance, { handoffTargetId: auditor.id });
      const checkpoint = await snapshot(cwd);
      await this.recordCheckpoint(job, author.id, written.text, before, checkpoint);
      const handoffCount = job.handoffs.length;
      if (!await this.room.runHandoffs(job)) return;
      room = this.room.current(job);
      const test = room.taskState.test;
      let evidence: Awaited<ReturnType<typeof runCommand>> | undefined;
      if (test) {
        evidence = await this.turns.execute(job, cwd, test);
        room = this.room.current(job);
        this.room.change(room, "coding", {
          lastTestCommand: JSON.stringify([test.command, ...test.args]), lastTestExitCode: evidence.code ?? undefined,
        }, system("test_result", "Task verification finished", { command: test, ...evidence }));
      }
      const reviewed = test || handoffCount ? await snapshot(cwd) : checkpoint;
      this.room.current(job);
      if (reviewed.head !== before.head) throw new GitConflictError("Task HEAD changed during the writer turn");
      const exactDiff = await diff(cwd, base, reviewed);
      room = this.room.current(job);
      if (!written.handoff) this.room.queueControllerHandoff(job, author, auditor, "Review the actual code changes and verification", round);
      this.room.change(room, "auditing", { activeWriterRoleId: undefined });
      this.room.emit(room.id, "diff.updated", exactDiff);
      const copy = await createExperimentWorktree(workspace.repoRoot, reviewed.head, reviewed.worktreeTree);
      let result: Awaited<ReturnType<TurnRunner["runRole"]>>;
      try {
        this.room.current(job);
        const evidenceText = evidence && test ? JSON.stringify({ command: test, ...evidence }) : "No validation command was configured";
        const instructions = [
          written.handoff?.summary, "Independently review the changed code and verification. Your Git worktree is a disposable review copy.",
          "Base commit: " + base, "Audited worktree tree: " + reviewed.worktreeTree, "Git diff --stat:\n" + exactDiff.stat,
          "Changed files:\n" + exactDiff.files.join("\n"), "Git patch:\n" + exactDiff.patch.slice(0, 36000),
          "Actual command and result:\n" + evidenceText.slice(0, 18000),
          "Do not edit. Check the operator's explicit requirements and prohibitions. End the reply with AUDIT_PASS on its own line if correct and complete. Otherwise use AUDIT_MISSING: stable-issue-key | details. Use the same key for the same unresolved issue in later rounds.",
        ].filter(Boolean).join("\n\n");
        result = await this.turns.runRole(job, auditor, copy.path, "readonly", instructions, {
          handoffTargetId: author.id,
          readonlyScene: { repoRoot: workspace.repoRoot, head: reviewed.head, tree: reviewed.worktreeTree },
        });
      } finally {
        if (!job.unverified) await copy.cleanup();
      }
      room = this.room.current(job);
      // Some clients concatenate a progress sentence and the final verdict without a newline.
      if (!await this.room.runHandoffs(job, true)) return;
      room = this.room.current(job);
      const missing = result.text.match(/(?:^|[\r\n。！？.!?])\s*AUDIT_MISSING\s*[:：]\s*(\S[\s\S]*)$/i)?.[1]?.trim();
      const testFailed = !!evidence && (evidence.code !== 0 || evidence.timedOut);
      const issue = missing ?? (testFailed ? "verification | Fix the failed verification command and exit result." : undefined);
      const issueKey = issue?.split("|", 1)[0]?.trim().toLowerCase().replace(/\s+/g, " ");
      const pass = /(?:^|[\r\n。！？.!?])\s*AUDIT_PASS[。.!]?\s*$/u.test(result.text) &&
        !/AUDIT_MISSING/i.test(result.text) && !issue;
      this.room.append(room, { kind: "audit_verdict", actorType: "agent", actorId: auditor.id, contentText: result.text,
        payload: { pass, round, issueKey, tree: reviewed.worktreeTree, testExitCode: evidence?.code } });
      if (pass) {
        try {
          const sha = await commitAudited(cwd, reviewed, "fix: " + room.title.replace(/[\r\n]+/g, " ").slice(0, 100),
            room.taskState.taskBranch, () => { this.room.current(job); });
          room = this.room.current(job);
          this.room.change(room, afterDelivery, {
            lastAuditedTreeSha: reviewed.worktreeTree, finalCommitSha: sha, activeWriterRoleId: undefined,
          }, { kind: "commit_created", actorType: "agent", actorId: author.id, contentText: sha,
            payload: { tree: reviewed.worktreeTree, branch: room.taskState.taskBranch,
              summary: result.text, testExitCode: evidence?.code } });
          return;
        } catch (error) {
          if (!(error instanceof GitConflictError)) throw error;
          this.room.change(this.room.current(job), "paused", {
            pauseReason: "Worktree changed after audit; review again", lastAuditedTreeSha: undefined,
          }, system("paused", error.message));
          return;
        }
      }
      const madeProgress = before.worktreeTree !== reviewed.worktreeTree;
      room = this.room.current(job);
      stalled = !issueKey || madeProgress ? 0 : issueKey === previousIssue ? stalled + 1 : 1;
      previousIssue = issueKey;
      if (!issue || stalled >= 2 || round === auditRounds) {
        const reason = !issue ? "Could not identify a valid independent audit verdict" :
          stalled >= 2 ? "Two audit rounds made no code progress on the same issue" : "Reached five audit rounds";
        this.room.change(room, "awaiting_approval", {
          consecutiveStallCount: stalled, pauseReason: reason,
        }, system("paused", reason, { issueKey, round, detail: issue }));
        return;
      }
      if (!result.handoff) this.room.queueControllerHandoff(job, auditor, author, issue, round);
      this.room.change(room, "coding", { activeWriterRoleId: author.id, consecutiveStallCount: stalled });
      guidance = "Address the independent audit and continue the active task.\nAUDIT_MISSING: " + issue +
        (result.handoff ? "\nRepair handoff: " + result.handoff.summary : "");
    }
  }

  async scene(room: RoomRecord): Promise<ExperimentScene> {
    const { worktreePath } = room.taskState;
    const { repoRoot } = this.room.workspace(room.workspaceId);
    const current = await this.taskSnapshot(worktreePath);
    if (current) return { repoRoot, head: current.head, tree: current.worktreeTree };
    if (worktreePath && !this.store.listEvents(room.id).some(({ kind, payload }) =>
      kind === "worktree_missing" && (payload as { worktreePath?: string } | undefined)?.worktreePath === worktreePath)) {
      this.room.append(room, system("worktree_missing", "任务工作树已不存在，本轮只读对话将使用主仓库 HEAD。", { worktreePath }));
    }
    return { repoRoot, head: await currentHead(repoRoot) };
  }

  async runExperiment(
    job: Job, role: RoleProfile, description: string, authorized: CommandSpec | undefined, command: CommandSpec | undefined,
    readonlyScene?: ExperimentScene,
    turnSignal?: AbortSignal,
  ) {
    turnSignal?.throwIfAborted();
    if (authorized && command && (command.command !== authorized.command ||
      JSON.stringify(command.args) !== JSON.stringify(authorized.args))) {
      throw new Error("The operator did not authorize that experiment command");
    }
    if (!authorized && (!readonlyScene || !command)) throw new Error("Provide a permitted read-only Git experiment or obtain operator authorization");
    const requested = (authorized ?? command)!;
    const current = this.room.current(job);
    const scene = readonlyScene ?? await this.scene(current);
    this.room.current(job);
    const copy = await createExperimentWorktree(scene.repoRoot, scene.head, scene.tree, { indexOnly: !authorized });
    let result: Awaited<ReturnType<TurnRunner["execute"]>>;
    let canRemove = true;
    try {
      turnSignal?.throwIfAborted();
      if (authorized) {
        const paths = this.room.workspace(current.workspaceId).settings?.symlinkFiles ?? [];
        await protectWorkspacePaths(copy.path, paths);
        await copyProtectedWorkspaceFiles(scene.repoRoot, copy.path, paths, turnSignal ?? job.controller.signal);
      }
      const executable = authorized ?? await prepareAutonomousExperiment(copy.path, requested);
      result = await this.turns.execute(job, copy.path, executable, turnSignal);
    } catch (error) {
      if (error instanceof ProcessExitUnconfirmedError) canRemove = false;
      throw error;
    } finally {
      if (canRemove) await copy.cleanup();
    }
    const payload = { ...result, command: requested, worktreePath: copy.path, autonomous: !authorized };
    const text = description + "\n" + result.output;
    turnSignal?.throwIfAborted();
    const completed = this.room.current(job);
    const event = this.store.transaction(() => {
      const recorded = this.store.appendEvent(completed, {
        kind: "experiment_result", actorType: "agent", actorId: role.id, contentText: text, payload,
      });
      this.store.indexMemory({
        workspaceId: completed.workspaceId, roomId: completed.id, sourceEventId: recorded.id, sourceKind: "experiment",
        title: description, rawText: text,
      });
      return recorded;
    });
    this.room.emit(completed.id, "event.appended", event);
    return { ...payload, eventId: event.id };
  }
}
