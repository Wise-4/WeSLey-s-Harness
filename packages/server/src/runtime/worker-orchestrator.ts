import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { CommandSpec, ExecutionNode, GitSnapshot, OrganizationState, RoleProfile, WorkerBatch } from "@myharness/shared";
import { HttpError } from "../errors.js";
import { checkProtectedCleanupIndex, commitAudited, compareDiff, copyProtectedWorkspaceFiles, createTaskWorktree, currentHead, diff, equalSnapshot, git, GitConflictError, protectedWorkspacePaths, protectWorkspacePaths, removeProtectedWorkspaceFiles, restore, roomTaskFileRoot, snapshot, temporaryDirectory, updateRefs, worktreeHasUnprotectedChanges } from "../git/git-guard.js";
import { WorktreeProtectionError } from "../git/worktree-environment.js";
import { ProcessExitUnconfirmedError } from "../process/process-supervisor.js";
import type { RoomRecord, Store, WorkspaceRecord } from "../storage/store.js";
import type { DeliveryService } from "./delivery-service.js";
import type { WorkerAssignment } from "./mcp-actions.js";
import { bounded, OrganizationContext, type QueueWorkers } from "./organization-context.js";
import { errorMessage, system, type RoomStateOperations } from "./room-state.js";
import type { TurnRunner } from "./turn-runner.js";
import type { Job } from "./turn-types.js";
import { readyAssignments, registerAssignments } from "./work-plan.js";
import { runWorkspaceSetup } from "./workspace-setup.js";

const workerPending = ({ workerStage }: ExecutionNode) =>
  workerStage === "queued" || workerStage === "running" || workerStage === "interrupted" || workerStage === "failed";
const workerResult = ({ id, roleId, goal, workerStage, commit, worktree, progress, summary, changes }: ExecutionNode) =>
  ({ id, roleId, goal, stage: workerStage, commit, worktree, progress, summary, changes });
const workerStat = (repo: string, base: string, commit: string) =>
  git(repo, ["diff", "--stat=120,60,40", "--no-ext-diff", "--no-color", "--end-of-options", base, commit, "--"], { isolated: true });

export class WorkerOrchestrator extends OrganizationContext {
  constructor(turns: TurnRunner, delivery: DeliveryService, rooms: RoomStateOperations, role: (id: string) => RoleProfile,
    store: Store, dataDir: string, dispatchWorkers: QueueWorkers) {
    super(turns, delivery, rooms, role, store, dataDir, dispatchWorkers);
  }

  async queueWorkers(job: Job, parentId: string, tasks: WorkerAssignment[], checkTurn: () => void) {
    const workers = this.org(job).delegation?.workerRoleIds;
    for (const task of tasks) {
      this.poolRole(job, task.roleId);
      if (workers?.length && !workers.includes(task.roleId)) throw new Error("派单与用户指定的实现角色不符：" + workers.join(", "));
      if (task.reworkOf) this.workerEvidenceNode(job, parentId, task.reworkOf);
    }
    checkTurn();
    const org = this.org(job);
    const added = registerAssignments(org.nodes, parentId, tasks);
    const nodes = added.length ? [...org.nodes, ...added] : org.nodes;
    if (added.length) this.update(job, { nodes });
    const ids = new Map(nodes.filter(n => n.planItemKey).map(n => [n.planItemKey!, n.id]));
    return { items: tasks.map(t => ({ planItemKey: t.planItemKey!, nodeId: ids.get(t.planItemKey!)! })) };
  }

/** Only the engineering loop freezes a new Git boundary. Side planners can register work while it awaits I/O. */
  async activatePlannedBatch(job: Job) {
    const room = await this.delivery.ensureTaskWorktree(job);
    const cwd = await this.parentWorktree(room);
    const opening = await snapshot(cwd);
    const base = await this.treeCommit(cwd, opening.worktreeTree, [opening.head]);
    const assignments = readyAssignments(this.org(job).nodes);
    if (!assignments.size) return;
    const batch: WorkerBatch = { id: randomUUID(), base, opening, nodeIds: [...assignments.keys()] };
    const ref = this.batchRef(room.id, batch.id, "base");
    await updateRefs(cwd, [`create ${ref} ${base}`], () => this.rooms.current(job));
    try {
      const org = this.org(job);
      this.update(job, { workerBatch: batch, nodes: org.nodes.map(n => assignments.has(n.id) ?
        { ...n, inputs: assignments.get(n.id) } : n) });
    } catch (error) {
      if (this.rooms.getRoom(room.id).taskState.organization?.workerBatch?.id !== batch.id) {
        await updateRefs(cwd, [`delete ${ref} ${base}`]).catch(() => undefined);
      }
      throw error;
    }
  }

  async resolveWorker(job: Job, key: string, test: CommandSpec) {
    const n = this.org(job).nodes.find(n => n.planItemKey === key);
    if (n?.resolution) return;
    if (n?.workerStage !== "conflict" || !n.commit) throw new Error("Only an identified conflicting child output can be reconciled");
    const cwd = await this.parentWorktree(this.rooms.current(job));
    const before = await snapshot(cwd);
    const check = await this.turns.execute(job, cwd, test);
    if (!equalSnapshot(before, await snapshot(cwd))) throw new GitConflictError("Resolution check changed its candidate");
    const room = this.rooms.current(job);
    const event = this.rooms.append(room, system("test_result", check.output.slice(-8000), {
      command: test, code: check.code, timedOut: check.timedOut, tree: before.worktreeTree,
      taskSourceEventId: job.sourceEventId, resolvedNodeId: n.id,
    }));
    if (check.timedOut || check.code !== 0) throw new Error("Resolved output failed its integration check");
    const commit = await this.treeCommit(cwd, before.worktreeTree, [before.head,n.commit]);
    await updateRefs(cwd, [`update refs/myharness/resolutions/${room.id}/${n.id} ${commit}`], () => this.rooms.current(job));
    this.setNode(job,n.id,{ workerStage: "merged", status: "completed", progress: "Reconciled and verified in the parent worktree.",
      resolution: { commit, tree: before.worktreeTree, testEventId: event.id } });
  }

  private batchRef(roomId: string, batchId: string, kind: "base" | "integration") {
    return `refs/myharness/worker-batches/${roomId}/${batchId}/${kind}`;
  }

  private batchNodes(org: OrganizationState, batch: WorkerBatch) {
    const ids = new Set(batch.nodeIds);
    return org.nodes.filter(({ id }) => ids.has(id));
  }

  async reconcileWorkers(room: RoomRecord, org: OrganizationState, inspectParent: boolean): Promise<OrganizationState> {
    const batch = org.workerBatch;
    if (!batch) return org;
    const repo = this.rooms.project(room).repoRoot;
    const updates = new Map<string, ExecutionNode>();
    for (const node of this.batchNodes(org, batch)) {
      if (node.workerStage === "merged" || node.workerStage === "conflict" || node.workerStage === "queued") continue;
      const commit = await this.childOutput(room, node.id);
      if (!commit && !node.commit) continue;
      const ancestry = commit && (await git(repo, ["rev-list", "--parents", "-n", "1", commit], { isolated: true })).trim();
      if (ancestry !== `${commit} ${batch.base}` || (node.commit && node.commit !== commit)) {
        updates.set(node.id, { ...node, commit: undefined, status: "failed", workerStage: "conflict", endedAt: node.endedAt ?? Date.now(),
          progress: "The recorded child output no longer matches its room-owned Git reference." });
      } else if (node.workerStage !== "committed") {
        const stat = await workerStat(repo, batch.base, commit);
        updates.set(node.id, this.committedWorker(node, commit, stat));
      }
    }
    const integration = batch.integration;
    if (integration && inspectParent) {
      const current = await snapshot(await this.parentWorktree(room)).catch(() => undefined);
      if (current && equalSnapshot(current, { ...batch.opening, worktreeTree: integration.tree })) {
        const planned = new Set(integration.nodeIds);
        for (const node of this.batchNodes(org, batch)) {
          const observed = updates.get(node.id) ?? node;
          if (planned.has(node.id) && observed.workerStage === "committed") {
            updates.set(node.id, { ...observed, workerStage: "merged", progress: "Applied to the parent worktree." });
          }
        }
      }
    }
    return updates.size ? { ...org, nodes: org.nodes.map(node => updates.get(node.id) ?? node) } : org;
  }

  private async childOutput(room: RoomRecord, nodeId: string): Promise<string> {
    const repo = this.rooms.project(room).repoRoot;
    const ref = this.childRef(room.id, nodeId);
    return (await git(repo, ["rev-parse", "--quiet", "--verify", `${ref}^{commit}`], { isolated: true }).catch((error: unknown) => {
      if ((error as { code?: unknown }).code === 1) return "";
      throw error;
    })).trim();
  }

  private committedWorker(node: ExecutionNode, commit: string, changes: string): ExecutionNode {
    return { ...node, status: "completed", workerStage: "committed", endedAt: Date.now(), progress: "Child output committed.", commit, changes };
  }

  private async initializeWorker(job: Job, batch: WorkerBatch, id: string, workspace: WorkspaceRecord, cwd: string, retained: boolean) {
    const parent = this.rooms.current(job).taskState.worktreePath!;
    const paths = await protectedWorkspacePaths(parent);
    const command = workspace.settings?.setupCommand;
    const signal = job.controller.signal;
    this.rooms.current(job);
    if (retained && !paths.length && (await protectedWorkspacePaths(cwd)).length) {
      throw new WorktreeProtectionError("Protected workspace file mappings changed since checkout");
    }
    await protectWorkspacePaths(cwd, paths);
    // Publish the path only after the Git snapshot guard can exclude the mapped files.
    this.setNode(job, id, { worktree: cwd });
    const tree = batch.opening.worktreeTree;
    if (retained && !equalSnapshot(await snapshot(cwd), { head: batch.base, indexTree: tree, worktreeTree: tree })) {
      throw new WorktreeProtectionError("Worker worktree changed before setup finished. Preserve its edits and restore the checkout before retrying setup.");
    }
    signal.throwIfAborted();
    await copyProtectedWorkspaceFiles(parent, cwd, paths, signal);
    const setup = await runWorkspaceSetup(this.turns, job, cwd, command);
    if (setup.status === "passed" && command && paths.length) await checkProtectedCleanupIndex(cwd);
    this.setNode(job, id, { workerSetup: setup });
    if (setup.status === "failed") {
      throw new Error(setup.exitCode === undefined ? setup.detail : `${setup.detail} (exit ${setup.exitCode})`);
    }
  }

  private async runWorker(job: Job, batch: WorkerBatch, node: ExecutionNode) {
    const { id } = node;
    const room = this.rooms.current(job);
    const workspace = this.rooms.projectWorkspace(room);
    const { repoRoot } = workspace;
    const name = room.id + "-" + BigInt("0x" + id.replaceAll("-", "")).toString();
    const path = node.worktree ?? join(dirname(room.taskState.worktreePath!), name);
    const branch = "feat/myharness-" + basename(path);
    const exists = await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    const retained = exists && await roomTaskFileRoot(repoRoot, this.dataDir, room.id, path, branch)
      .then(async cwd => await currentHead(cwd) === batch.base ? cwd : undefined).catch(() => undefined);
    if ((exists || node.worktree) && !retained) {
      this.setNode(job, id, { status: "failed", workerStage: "conflict", endedAt: Date.now(),
        progress: "The interrupted checkout could not be verified. Inspect its retained worktree before replacing it." });
      return;
    }
    const setupPending = node.workerSetup ? node.workerSetup.status !== "passed" : node.workerStage === "queued" || !retained;
    this.setNode(job, id, { status: "running", workerStage: "running", startedAt: node.workerStage === "queued" ? Date.now() : node.startedAt,
      endedAt: undefined, progress: setupPending ? "Preparing worker workspace." : "Starting worker.",
      ...(setupPending && { workerSetup: { status: "running" } }),
    });
    try {
      const worktreePath = retained || (await createTaskWorktree(repoRoot, path, branch, batch.base)).worktreePath;
      if (setupPending) await this.initializeWorker(job, batch, id, workspace, worktreePath, !!retained);
      else await checkProtectedCleanupIndex(worktreePath);
      if (setupPending) this.setNode(job, id, { progress: "Starting worker." });
      const assignment = node.goal! + (node.planItemKey ? "\n\n" + JSON.stringify({ planItemKey:node.planItemKey, writeScope:node.writeScope, rationale:node.rationale, inputs:node.inputs }) : "");
      const prompt = exists && node.workerStage !== "queued"
        ? "Continue this worker assignment in the retained worktree. Inspect the existing partial edits before making changes.\n\n" + assignment
        : assignment;
      const { text, turnId } = await this.turn(job, id, prompt, [], worktreePath);
      this.setNode(job, id, { summary: text.slice(0, 4000), completionTurnId: turnId, progress: "Saving child output." });
      const after = await snapshot(worktreePath);
      if (after.head !== batch.base) throw new GitConflictError("Child worktree HEAD changed outside the controller");
      const commit = await commitAudited(worktreePath, after, "Straw subtask snapshot", branch, () => this.rooms.current(job), this.childRef(room.id, id));
      const stat = await workerStat(repoRoot, batch.base, commit);
      this.setNode(job, id, this.committedWorker(this.org(job).nodes.find(entry => entry.id === id)!, commit, stat));
    } catch (error) {
      if (this.rooms.active(job)) {
        const current = this.org(job).nodes.find(entry => entry.id === id)!;
        if (current.workerStage === "running") {
          const failedSetup = current.workerSetup?.status === "running";
          const sanitized = failedSetup && !(error instanceof WorktreeProtectionError || error instanceof GitConflictError);
          const progress = sanitized
            ? error instanceof ProcessExitUnconfirmedError ? "Worker workspace setup process did not exit."
              : "Could not finish worker workspace setup. Inspect the retained worktree before resuming."
            : errorMessage(error).slice(0, 240);
          this.setNode(job, id, { status: "failed", workerStage: "failed", endedAt: Date.now(), progress,
            ...(failedSetup && { workerSetup: { status: "failed", detail: progress } }),
          });
          if (sanitized && !(error instanceof ProcessExitUnconfirmedError)) throw new Error(progress, { cause: error });
        }
      }
      throw error;
    }
  }

  private async releaseMergedWorker(job: Job, node: ExecutionNode) {
    const room = this.rooms.current(job);
    const { repoRoot } = this.rooms.project(room);
    const branch = "feat/myharness-" + basename(node.worktree!);
    const cwd = await roomTaskFileRoot(repoRoot, this.dataDir, room.id, node.worktree!, branch).catch(() => undefined);
    // Keep ignored products, concurrent edits and every unresolved worktree.
    if (!cwd || await currentHead(cwd) !== node.commit || await worktreeHasUnprotectedChanges(cwd)) return;
    await temporaryDirectory(async (hooksPath) => {
      this.rooms.current(job);
      await removeProtectedWorkspaceFiles(cwd);
      this.rooms.current(job);
      await git(repoRoot, ["worktree", "remove", "--", cwd], { hooksPath });
      await git(repoRoot, ["update-ref", "-d", "refs/heads/" + branch, node.commit!], { hooksPath });
    });
  }

  async runWorkerBatch(job: Job, batch: WorkerBatch, resumed: boolean) {
    const room = this.rooms.current(job);
    const org = this.org(job);
    const reconciled = await this.reconcileWorkers(room, org, true);
    if (reconciled !== org) this.update(job, { nodes: reconciled.nodes });
    const pending = this.batchNodes(reconciled, batch).filter(workerPending);
    // Other workers in the same batch may survive a provider failure and publish their output.
    await bounded(pending, room.taskState.team!.maxConcurrency, node => this.runWorker(job, batch, node));
    const cwd = await this.parentWorktree(this.rooms.current(job));
    const target = await this.integrateWorkers(job, cwd, batch);
    const nodes = this.batchNodes(this.org(job), batch);
    const conflicts = await Promise.all(nodes.filter(node => node.workerStage === "conflict" && node.commit).map(async node => {
      const detail = `Resolve child ${node.id} manually (git diff ${batch.base} ${node.commit}).`;
      const patch = await compareDiff(cwd, [batch.base, node.commit!]).catch((error: unknown) => {
        if ((error as { code?: unknown }).code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
      });
      return patch ? detail + "\n" + patch.patch.slice(0, 12000) : detail;
    }));
    const receipts = job.sourceEventId !== undefined ? this.store.roomEvents.taskAttemptReceipts(room.id, job.sourceEventId, this.store.roomEvents.roomEventCursor(room.id))
      .filter(r => nodes.some(n => n.id === r.nodeId)).map(r => ({ turnId: r.turnId, replyEventId: r.replyEventId, nodeId: r.nodeId, stopReason: r.stopReason,
        verification: r.verification, artifact: r.artifact })) : undefined;
    const feedback = ["Worker batch " + batch.id + " (frozen base " + batch.base + "). Reuse completed outputs and inspect conflicts before assigning more work.",
      resumed && "Unfinished on resume: " + JSON.stringify(pending.map(({ id, goal, workerStage }) => ({ id, goal, stage: workerStage }))),
      JSON.stringify(nodes.map(workerResult)), receipts && JSON.stringify(receipts), ...conflicts].filter(Boolean).join("\n\n");
    if (target) await this.delivery.recordCheckpoint(job, room.taskState.team!.astraRoleId, "Integrated subagent changes", batch.opening, target);
    this.update(job, { workerBatch: undefined, feedback });
    for (const node of nodes) {
      if (node.workerStage !== "merged") continue;
      await this.releaseMergedWorker(job, node).catch((error: unknown) => {
        this.rooms.current(job);
        this.setNode(job, node.id, { progress: "Applied; child worktree cleanup deferred: " + errorMessage(error).slice(0, 200) });
      });
    }
  }

  private async integrateWorkers(job: Job, cwd: string, batch: WorkerBatch): Promise<GitSnapshot | undefined> {
    const committed = this.batchNodes(this.org(job), batch).filter(node => node.workerStage === "committed");
    let plan = batch.integration;
    if (!plan && committed.length) {
      let combined = batch.base;
      const nodeIds: string[] = [];
      const conflicts = new Set<string>();
      for (const node of committed) {
        let tree: string;
        try {
          tree = (await git(cwd, ["merge-tree", "--write-tree", combined, node.commit!])).trim();
        } catch (error) {
          if ((error as { code?: unknown }).code !== 1) throw error;
          this.store.workers.recordWorkerConflict(job.roomId, node.id);
          conflicts.add(node.id);
          continue;
        }
        combined = await this.treeCommit(cwd, tree, [combined, node.commit!]);
        nodeIds.push(node.id);
      }
      const tree = (await git(cwd, ["rev-parse", `${combined}^{tree}`])).trim();
      plan = { tree, nodeIds };
      await updateRefs(cwd, [`update ${this.batchRef(job.roomId, batch.id, "integration")} ${combined}`], () => this.rooms.current(job));
      this.update(job, { workerBatch: { ...batch, integration: plan }, nodes: this.org(job).nodes.map(node =>
        conflicts.has(node.id) ? { ...node, workerStage: "conflict", progress: "Child changes conflict with another worker." } : node) },
      undefined, { turnSnapshot: batch.opening });
    }
    if (!plan) return;
    const planned = new Set(plan.nodeIds);
    const unapplied = new Set(committed.filter(node => planned.has(node.id)).map(({ id }) => id));
    const target = { ...batch.opening, worktreeTree: plan.tree };
    if (!unapplied.size) return;
    let conflict: string | undefined;
    const check = () => this.rooms.current(job);
    try {
      if (this.batchNodes(this.org(job), batch).some(node => planned.has(node.id) && node.workerStage === "conflict")) {
        throw new GitConflictError("The integration plan contains an unverifiable child output.");
      }
      await restore(cwd, target, batch.opening, check().taskState.taskBranch, check);
    } catch (error) {
      if (!(error instanceof GitConflictError)) throw error;
      conflict = "Parent worktree needs manual integration: " + error.message;
    }
    this.update(job, { nodes: this.org(job).nodes.map(node => unapplied.has(node.id)
      ? { ...node, workerStage: conflict ? "conflict" : "merged", progress: conflict ?? "Applied to the parent worktree." }
      : node) });
    return conflict ? undefined : target;
  }

  private async retainedDiff(repo: string, roomId: string, refId: string) {
    const ref = this.childRef(roomId, refId);
    const commit = (await git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"]).catch(() => "")).trim();
    if (!commit) return;
    const base = (await git(repo, ["rev-parse", commit + "^"])).trim();
    return { ...await compareDiff(repo, [base, commit]), source: "task" as const, base, target: commit, reviewable: false };
  }

  async childDiff(roomId: string, nodeId: string, dataDir: string) {
    const room = this.rooms.getRoom(roomId);
    const repo = this.rooms.project(room).repoRoot;
    if (!/^[a-f0-9-]{36}$/u.test(nodeId)) throw new HttpError(404, "Subtask not found");
    const retained = await this.retainedDiff(repo, roomId, nodeId);
    if (retained) return retained;
    const node = room.taskState.organization?.nodes.find((node) => node.id === nodeId && node.tier === "subagent");
    if (!node?.worktree) throw new HttpError(404, "Subtask worktree not found");
    const cwd = await roomTaskFileRoot(repo, dataDir, roomId, node.worktree, "feat/myharness-" + basename(node.worktree));
    const base = await currentHead(cwd);
    const current = await snapshot(cwd);
    return { ...await diff(cwd, base, current), source: "task" as const, base, target: current.worktreeTree, reviewable: false };
  }

  async verificationDiff(roomId: string, refId: string) {
    const room = this.rooms.getRoom(roomId);
    const repo = this.rooms.project(room).repoRoot;
    const result = await this.retainedDiff(repo, roomId, refId);
    if (!result) throw new HttpError(404, "Verified snapshot is unavailable");
    return result;
  }

  async retainedChildren(roomId: string) {
    const room = this.rooms.getRoom(roomId);
    const repo = this.rooms.project(room).repoRoot;
    const refs = (await git(repo, ["for-each-ref", "--format=%(refname) %(objectname)",
      this.childRef(roomId, ""), `refs/myharness/worker-batches/${roomId}/`, `refs/myharness/deliveries/${roomId}/`, `refs/myharness/resolutions/${roomId}/`])).trim();
    return async () => {
      if (refs) await temporaryDirectory(async (hooksPath) => {
        for (const line of refs.split("\n")) {
          const [ref, hash] = line.split(" ");
          await git(repo, ["update-ref", "-d", ref!, hash!], { hooksPath });
        }
      });
    };
  }
}
