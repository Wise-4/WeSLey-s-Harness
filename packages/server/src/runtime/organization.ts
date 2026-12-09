import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { CommandSpec, ExecutionNode, GitSnapshot, OrganizationState, RoleProfile, RoomStatus, TaskState } from "@myharness/shared";
import { commitAudited, compareDiff, copyProtectedWorkspaceFiles, createTaskWorktree, currentHead, diff, git, GitConflictError, protectWorkspacePaths, removeProtectedWorkspaceFiles, restore, roomTaskFileRoot, snapshot, temporaryDirectory, worktreeHasUnprotectedChanges } from "../git/git-guard.js";
import type { OrganizationAction } from "../transport/mcp-bridge.js";
import { HttpError } from "./inputs.js";
import { remoteAuthorization, type RemoteAuthorization } from "./permission-policy.js";
import type { DeliveryService } from "./delivery-service.js";
import { errorMessage, system, type RoomStateOperations } from "./room-state.js";
import type { Job, TurnOptions, TurnRunner } from "./turn-runner.js";

type Assignment = { roleId: string; task: string };
type ActionName = OrganizationAction["type"];
type Evidence = NonNullable<OrganizationState["evidence"]>;

const snapshotMatches = (a: GitSnapshot, b: GitSnapshot) =>
  a.head === b.head && a.indexTree === b.indexTree && a.worktreeTree === b.worktreeTree;
const evidenceSnapshot = (evidence: Evidence): GitSnapshot =>
  ({ head: evidence.head, indexTree: evidence.indexTree, worktreeTree: evidence.tree });

async function bounded<T, R>(items: T[], capacity: number, execute: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  let failed = false;
  const workers = await Promise.allSettled(Array.from({ length: Math.min(items.length, capacity) }, async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try { results[index] = await execute(items[index]!); }
      catch (error) { failed = true; throw error; }
    }
  }));
  for (const result of workers) if (result.status === "rejected") throw result.reason;
  return results;
}

export class Organization {
  constructor(private readonly turns: TurnRunner, private readonly delivery: DeliveryService, private readonly rooms: RoomStateOperations,
    private readonly role: (id: string) => RoleProfile, private readonly roles: () => RoleProfile[]) {}

  private org(job: Job) { return this.rooms.current(job).taskState.organization!; }

  private update(job: Job, patch: Partial<OrganizationState>, status?: RoomStatus, state?: Partial<TaskState>) {
    const room = this.rooms.current(job);
    return this.rooms.change(room, status ?? room.status, { ...state, organization: { ...room.taskState.organization!, ...patch } });
  }

  private node(job: Job, tier: ExecutionNode["tier"], roleId: string, summary: string, parentId?: string) {
    const org = this.org(job);
    const previous = tier !== "subagent" && org.nodes.find((node) => node.tier === tier);
    if (previous) {
      this.setNode(job, previous.id, { status: "running", endedAt: undefined });
      return previous.id;
    }
    const node: ExecutionNode = { id: randomUUID(), parentId, tier, roleId, summary, startedAt: Date.now(), status: "running" };
    this.update(job, { nodes: [...org.nodes, node] });
    return node.id;
  }

  private setNode(job: Job, id: string, patch: Partial<ExecutionNode>) {
    this.update(job, { nodes: this.org(job).nodes.map((node) => node.id === id ? { ...node, ...patch } : node) });
  }

  private async read(job: Job, role: RoleProfile, prompt: string, options: TurnOptions) {
    const scene = await this.delivery.scene(this.rooms.current(job));
    const copy = await this.delivery.acquireReadonlyCopy(job.roomId, scene);
    try { return await this.turns.runRole(job, role, copy.path, "readonly", prompt, options); }
    finally { if (!job.unverified) await copy.release(); }
  }

  async direct(job: Job, role: RoleProfile, prompt: string) {
    await this.delivery.checkTaskWorktree(job);
    await this.turns.runRole(job, role, this.repoRoot(job), "edit", prompt, {
      tier: "direct", conclusion: true, authorization: remoteAuthorization(prompt),
    });
  }

  private repoRoot(job: Job) {
    return this.rooms.workspace(this.rooms.current(job).workspaceId).repoRoot;
  }

  private async turn(job: Job, id: string, prompt: string, actions: ActionName[], cwd?: string, authorization?: RemoteAuthorization) {
    const node = this.org(job).nodes.find((node) => node.id === id)!;
    const role = this.role(node.roleId);
    const team = this.rooms.current(job).taskState.team!;
    let action: OrganizationAction | undefined;
    const options: TurnOptions = {
      tier: node.tier, instanceId: node.tier === "subagent" ? node.id : undefined, actions, authorization,
      onAction: (selected) => {
        this.rooms.current(job);
        const tasks = selected.type === "explore" || selected.type === "assign_workers" ? selected.tasks :
          selected.type === "assign_small" ? [selected] : [];
        for (const { roleId } of tasks) {
          this.role(roleId);
          if (selected.type !== "explore" && team.subagentRoleIds.length && !team.subagentRoleIds.includes(roleId)) {
            throw new Error("Choose a role in the execution pool");
          }
        }
        if (selected.type === "review" && selected.verdict === "approve" && this.org(job).evidence?.exitCode !== 0) throw new Error("Verification must pass before approval");
        action = selected;
      },
    };
    job.roleIds.add(role.id);
    if (cwd && node.tier !== "neon") this.setNode(job, id, { worktree: cwd });
    try {
      const result = cwd ? await this.turns.runRole(job, role, cwd, "edit", prompt, options) : await this.read(job, role, prompt, options);
      return { text: result.text, action };
    } catch (error) {
      if (this.rooms.active(job)) this.setNode(job, id, { status: "failed", endedAt: Date.now(), summary: errorMessage(error) });
      throw error;
    }
  }

  private roster(job: Job) {
    const team = this.rooms.current(job).taskState.team!;
    return JSON.stringify({ ...team, roles: this.roles().map(({ id, handle, displayName, model, effort, rolePrompt }) => ({
      id, handle, displayName, model: model ?? null, effort: effort ?? null, rolePrompt,
      eligibleForAssignment: !team.subagentRoleIds.length || team.subagentRoleIds.includes(id),
    })) });
  }

  async run(job: Job, authorization?: RemoteAuthorization) {
    const team = this.rooms.current(job).taskState.team!;
    if (this.org(job).phase === "neon") await this.delivery.checkTaskWorktree(job);
    const neon = this.node(job, "neon", team.neonRoleId, this.org(job).request);
    for (;;) {
      const org = this.org(job);
      if (org.phase === "done" || org.phase === "decision") return;
      if (org.phase === "neon") {
        const prompt = ["You are neon in the main repository. Answer the operator, handle direct local requests, investigate, assign a small task, or send astra background, goal, constraints and engineering preferences. Use roles marked eligibleForAssignment for small tasks.",
          this.roster(job), org.request, org.feedback].filter(Boolean).join("\n\n");
        const { action, text } = await this.turn(job, neon, prompt, ["explore", "assign_small", "assign_astra", "escalate_functional"], this.repoRoot(job), authorization);
        if (!action) { this.finish(job, text); return; }
        if (action.type === "explore") {
          const reports = await bounded(action.tasks, team.maxConcurrency, async ({ roleId, task }) => {
            const id = this.node(job, "subagent", roleId, task, neon);
            const { text } = await this.turn(job, id, task, []);
            this.setNode(job, id, { status: "completed", endedAt: Date.now(), summary: text.slice(0, 4000) });
            return text.slice(0, 4000);
          });
          this.update(job, { feedback: reports.join("\n\n") });
        } else if (action.type === "assign_small") {
          this.update(job, { phase: "small", small: { roleId: action.roleId, task: action.task, test: action.test },
            assignment: { background: org.request, goal: action.task, constraints: [], preferences: "" } });
        } else if (action.type === "assign_astra") {
          const { background, goal, constraints, preferences } = action;
          this.update(job, { phase: "astra", assignment: { background, goal, constraints, preferences }, feedback: undefined });
        } else if (action.type === "escalate_functional") this.decision(job, action, "neon");
      } else if (org.phase === "small") {
        const small = org.small!;
        const id = this.node(job, "subagent", small.roleId, small.task, neon);
        const { text } = await this.edit(job, id, small.task, []);
        this.setNode(job, id, { status: "completed", endedAt: Date.now(), summary: text.slice(0, 4000) });
        await this.verify(job, this.rooms.current(job).taskState.test ?? small.test, text);
      } else if (org.phase === "astra") {
        const astra = this.node(job, "astra", team.astraRoleId, org.assignment?.goal ?? org.request, neon);
        const prompt = ["You are astra. Implement the goal in this task worktree or delegate isolated editing tasks to roles marked eligibleForAssignment. Multiple tasks may use the same role, including your own. Resolve conflicts here. Report only with a full functional regression command.",
          this.roster(job), JSON.stringify(org.assignment), org.feedback].filter(Boolean).join("\n\n");
        const { action } = await this.edit(job, astra, prompt, ["assign_workers", "report", "escalate_functional"]);
        if (!action) throw new Error("Astra must report verification, assign workers, or escalate an ambiguity");
        if (action.type === "assign_workers") {
          const feedback = await this.workers(job, astra, action.tasks);
          this.update(job, { feedback });
        } else if (action.type === "report") {
          await this.verify(job, this.rooms.current(job).taskState.test ?? action.test, action.summary);
          this.setNode(job, astra, { status: "completed", endedAt: Date.now(), summary: action.summary, changes: this.org(job).evidence?.stat });
        } else if (action.type === "escalate_functional") {
          this.update(job, { phase: "review", evidence: undefined, feedback: "Astra requests a functional decision. Escalate this question and options to the operator: " + JSON.stringify(action) });
        }
      } else {
        await this.review(job, neon);
      }
    }
  }

  private async edit(job: Job, id: string, prompt: string, actions: ActionName[]) {
    const room = await this.delivery.ensureTaskWorktree(job);
    const cwd = room.taskState.worktreePath!;
    const before = await snapshot(cwd);
    this.update(job, {}, "coding", { lastAuditedTreeSha: undefined, finalCommitSha: undefined, turnSnapshot: before });
    const result = await this.turn(job, id, prompt, actions, cwd);
    const after = await snapshot(cwd);
    await this.delivery.recordCheckpoint(job, this.org(job).nodes.find((node) => node.id === id)!.roleId, result.text, before, after);
    const node = this.org(job).nodes.find((entry) => entry.id === id)!;
    if (node.tier === "subagent") {
      const base = await this.treeCommit(cwd, before.worktreeTree, [before.head]);
      const commit = await this.treeCommit(cwd, after.worktreeTree, [base]);
      await temporaryDirectory((hooksPath) => git(cwd, ["update-ref", this.childRef(job.roomId, id), commit, ""], { hooksPath }));
      this.setNode(job, id, { commit });
    }
    if (after.worktreeTree !== before.worktreeTree) {
      const changes = await diff(cwd, before.worktreeTree, after);
      this.setNode(job, id, { changes: changes.stat });
    }
    return result;
  }

  private async workers(job: Job, parent: string, tasks: Assignment[]) {
    const room = this.rooms.current(job);
    const cwd = room.taskState.worktreePath!;
    const before = await snapshot(cwd);
    const base = await this.treeCommit(cwd, before.worktreeTree, [before.head]);
    const children = await bounded(tasks, room.taskState.team!.maxConcurrency, async ({ roleId, task }) => {
      const id = this.node(job, "subagent", roleId, task, parent);
      // Use the same registered naming scheme as room worktrees. Interrupted workers
      // stay visible to the existing inspect, archive and batch-clean operations.
      const name = job.roomId + "-" + BigInt("0x" + id.replaceAll("-", "")).toString();
      const branch = "feat/myharness-" + name;
      const path = join(dirname(cwd), name);
      this.setNode(job, id, { worktree: path });
      const { worktreePath } = await createTaskWorktree(cwd, path, branch, base);
      const workspace = this.rooms.workspace(room.workspaceId);
      const protectedPaths = workspace.settings?.symlinkFiles ?? [];
      await protectWorkspacePaths(worktreePath, protectedPaths);
      await copyProtectedWorkspaceFiles(workspace.repoRoot, worktreePath, protectedPaths, job.controller.signal);
      const { text } = await this.turn(job, id, task, [], worktreePath);
      const after = await snapshot(worktreePath);
      if (after.head !== base) throw new GitConflictError("Child worktree HEAD changed outside the controller");
      const commit = await commitAudited(worktreePath, after, "myHarness subtask snapshot", branch, () => this.rooms.current(job));
      const changes = await compareDiff(cwd, [base, commit]);
      await temporaryDirectory(async (hooksPath) => {
        await git(cwd, ["update-ref", this.childRef(job.roomId, id), commit, ""], { hooksPath });
        this.setNode(job, id, { status: "completed", endedAt: Date.now(), changes: changes.stat, summary: text.slice(0, 4000), commit });
        // Keep ignored build products and concurrent changes in the managed tree.
        if (await worktreeHasUnprotectedChanges(worktreePath)) return;
        await removeProtectedWorkspaceFiles(worktreePath);
        await git(cwd, ["worktree", "remove", "--", worktreePath], { hooksPath });
        await git(cwd, ["update-ref", "-d", "refs/heads/" + branch, commit], { hooksPath });
      });
      return { id, commit, text: text.slice(0, 4000), stat: changes.stat };
    });
    let combined = base;
    const reports: string[] = [];
    for (const child of children) {
      this.rooms.current(job);
      try {
        const tree = (await git(cwd, ["merge-tree", "--write-tree", combined, child.commit])).trim();
        combined = await this.treeCommit(cwd, tree, [combined, child.commit]);
        reports.push(child.id + " merged: " + child.text + "\n" + child.stat);
      } catch (error) {
        if ((error as { code?: number }).code !== 1) throw error;
        // Preserve both immutable versions. Astra applies the conflicting change in its own editable turn.
        const patch = await compareDiff(cwd, [base, child.commit]);
        const detail = "Resolve child " + child.id + " manually (git diff " + base + " " + child.commit + ").\n" + patch.patch.slice(0, 12000);
        reports.push(detail);
        this.setNode(job, child.id, { changes: child.stat + "\nMerge conflict: " + child.commit });
      }
    }
    const tree = (await git(cwd, ["rev-parse", combined + "^{tree}"])).trim();
    const after = { ...before, worktreeTree: tree };
    this.rooms.current(job);
    await restore(cwd, after, before, room.taskState.taskBranch);
    await this.delivery.recordCheckpoint(job, room.taskState.team!.astraRoleId, "Integrated subagent changes", before, after);
    return reports.join("\n\n");
  }

  private childRef(roomId: string, nodeId: string) {
    return "refs/myharness/subtasks/" + roomId + "/" + nodeId;
  }

  async childDiff(roomId: string, nodeId: string, dataDir: string) {
    const room = this.rooms.getRoom(roomId);
    const repo = this.rooms.workspace(room.workspaceId).repoRoot;
    if (!/^[a-f0-9-]{36}$/u.test(nodeId)) throw new HttpError(404, "Subtask not found");
    const ref = this.childRef(roomId, nodeId);
    const commit = (await git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"]).catch(() => "")).trim();
    if (commit) {
      const base = (await git(repo, ["rev-parse", commit + "^"])).trim();
      return { ...await compareDiff(repo, [base, commit]), source: "task" as const, base, target: commit, reviewable: false };
    }
    const node = room.taskState.organization?.nodes.find((node) => node.id === nodeId && node.tier === "subagent");
    if (!node?.worktree) throw new HttpError(404, "Subtask worktree not found");
    const cwd = await roomTaskFileRoot(repo, dataDir, roomId, node.worktree, "feat/myharness-" + basename(node.worktree));
    const base = await currentHead(cwd);
    const current = await snapshot(cwd);
    return { ...await diff(cwd, base, current), source: "task" as const, base, target: current.worktreeTree, reviewable: false };
  }

  async retainedChildren(roomId: string) {
    const room = this.rooms.getRoom(roomId);
    const repo = this.rooms.workspace(room.workspaceId).repoRoot;
    const refs = (await git(repo, ["for-each-ref", "--format=%(refname) %(objectname)", this.childRef(roomId, "")])).trim();
    return async () => {
      if (refs) await temporaryDirectory(async (hooksPath) => {
        for (const line of refs.split("\n")) {
          const [ref, hash] = line.split(" ");
          await git(repo, ["update-ref", "-d", ref!, hash!], { hooksPath });
        }
      });
    };
  }

  private async treeCommit(cwd: string, tree: string, parents: string[]) {
    return (await git(cwd, ["commit-tree", "--no-gpg-sign", tree, ...parents.flatMap((sha) => ["-p", sha]), "-m", "myHarness subtask snapshot"])).trim();
  }

  private async verify(job: Job, test: CommandSpec, summary: string) {
    const room = this.rooms.current(job);
    const cwd = room.taskState.worktreePath!;
    const before = await snapshot(cwd);
    this.rooms.current(job);
    const result = await this.turns.execute(job, cwd, test);
    const after = await snapshot(cwd);
    if (!snapshotMatches(before, after)) throw new GitConflictError("Verification changed the task snapshot; review the changed files and rerun");
    const actual = await diff(cwd, room.taskState.baseCommitSha!, after);
    const exitCode = result.timedOut ? -1 : result.code ?? -1;
    const verification = JSON.stringify([test.command, ...test.args]) + " exit=" + exitCode + "\n" + result.output.slice(-8000);
    const evidence: Evidence = { head: after.head, indexTree: after.indexTree, tree: after.worktreeTree, files: actual.files, stat: actual.stat, exitCode, verification, test };
    const previous = this.org(job).evidence;
    const stalled = exitCode !== 0 && previous?.tree === evidence.tree && previous.exitCode === exitCode && previous.verification === verification;
    this.rooms.append(this.rooms.current(job), system("test_result", verification, { command: test, ...result, tree: evidence.tree }));
    this.rooms.emit(job.roomId, "diff.updated", actual);
    this.update(job, { phase: exitCode === 0 ? "review" : "astra", evidence,
      feedback: exitCode === 0 ? summary : "Regression failed. Fix the cause before reporting.\n" + verification }, "auditing",
      { lastTestCommand: JSON.stringify([test.command, ...test.args]), lastTestExitCode: exitCode });
    if (stalled) throw new Error("Regression failed twice on the same unchanged tree; inspect the verification result before resuming");
  }

  private async review(job: Job, neon: string) {
    const room = this.rooms.current(job);
    const org = this.org(job);
    const evidence = org.evidence;
    const cwd = room.taskState.worktreePath!;
    let patch = "";
    if (evidence) {
      const actual = await snapshot(cwd);
      if (!snapshotMatches(actual, evidenceSnapshot(evidence))) {
        this.update(job, { phase: "astra", feedback: "The task changed after regression verification. Recheck and report.", evidence: undefined });
        return;
      }
      patch = (await diff(cwd, room.taskState.baseCommitSha!, actual)).patch;
    }
    const prompt = ["You are neon in final review. Approve only verified work. Return nonfunctional issues to astra. Escalate functional choices to the operator.",
      org.request, org.feedback, evidence && JSON.stringify({ ...evidence, test: undefined }), patch.slice(0, 36000)].filter(Boolean).join("\n\n");
    const { action } = await this.turn(job, neon, prompt, evidence ? ["review", "escalate_functional"] : ["escalate_functional"]);
    if (action?.type === "escalate_functional") { this.decision(job, action, "astra"); return; }
    if (action?.type !== "review" || !evidence) throw new Error("A structured final verdict is required");
    if (action.verdict === "revise_non_functional") {
      if (org.revisionCount >= 2) {
        this.decision(job, { question: "Two revision rounds have finished. " + action.summary,
          options: [{ id: "revise", label: "Authorize another engineering revision" }, { id: "review", label: "Reconsider the verified delivery" }] }, "review", "revision_limit");
        return;
      }
      this.update(job, { phase: "astra", revisionCount: org.revisionCount + 1, feedback: action.summary, evidence: undefined });
      return;
    }
    const sha = await commitAudited(cwd, evidenceSnapshot(evidence), action.summary.slice(0, 240), room.taskState.taskBranch, () => this.rooms.current(job));
    const current = this.rooms.current(job);
    this.rooms.change(current, "auditing", { lastAuditedTreeSha: evidence.tree, finalCommitSha: sha },
      system("commit_created", sha, { summary: action.summary, tree: evidence.tree, testExitCode: evidence.exitCode }));
    this.finish(job, action.summary);
  }

  private decision(job: Job, card: { question: string; options: { id: string; label: string }[] }, resumePhase: OrganizationState["resumePhase"], kind: "functional" | "revision_limit" = "functional") {
    const decision = { id: randomUUID(), kind, question: card.question, options: card.options };
    const nodes = this.org(job).nodes.map((node) => node.status === "running" ? { ...node, status: "waiting" as const } : node);
    const room = this.update(job, { phase: "decision", decision, resumePhase, nodes }, "awaiting_approval");
    this.rooms.append(room, system("decision_requested", decision.question, decision));
  }

  private finish(job: Job, summary: string) {
    const org = this.org(job);
    const briefing = { summary, files: org.evidence?.files ?? [], verification: org.evidence?.verification ?? "" };
    const nodes = org.nodes.map((node) => node.tier === "neon" ? { ...node, status: "completed" as const, endedAt: Date.now(), summary } : node);
    const room = this.update(job, { phase: "done", nodes, briefing }, "idle");
    this.rooms.append(room, system("briefing", summary, briefing));
  }
}
