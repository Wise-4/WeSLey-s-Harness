import { randomUUID } from "node:crypto";
import type { Delegation, ExecutionNode, GitSnapshot, OrganizationState, RoleProfile, RoomStatus, TaskState } from "@myharness/shared";
import { createExperimentWorktree, equalSnapshot, git, GitConflictError, roomTaskFileRoot, snapshot } from "../git/git-guard.js";
import type { Store, RoomEventInput, RoomRecord } from "../storage/store.js";
import { validateAcceptanceChecklist, validateAuditItems } from "./acceptance.js";
import type { DeliveryService } from "./delivery-service.js";
import type { DispatchReceipt, OrganizationAction, WorkerAssignment, WorkerExperienceInput } from "./mcp-actions.js";
import { errorMessage, system, type RoomStateOperations } from "./room-state.js";
import type { TurnOptions, TurnRunner } from "./turn-runner.js";
import type { Job } from "./turn-types.js";
import { encodeContext } from "./work-context.js";

type ActionName = OrganizationAction["type"];
export interface VerificationHistory {
  refId?: string;
  exitCode: number;
  nodes: Array<Pick<ExecutionNode, "id" | "roleId">>;
}
export interface TurnOutcome {
  text: string;
  action?: OrganizationAction;
  turnId: string;
  throughEventId?: number;
}
export type QueueWorkers = (job: Job, parentId: string, tasks: WorkerAssignment[], checkTurn: () => void) => Promise<DispatchReceipt>;

async function checkReviewCopy(path: string, candidate: GitSnapshot) {
  const actual = await snapshot(path);
  if (!equalSnapshot(actual, { head: candidate.head, indexTree: candidate.worktreeTree, worktreeTree: candidate.worktreeTree })) {
    throw new GitConflictError("The review checkout differs from the verified candidate. Restore local changes and verify the candidate before reporting.");
  }
}

export async function bounded<T, R>(items: T[], capacity: number, execute: (item: T) => Promise<R>): Promise<R[]> {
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

export class OrganizationContext {
  constructor(
    protected readonly turns: TurnRunner,
    protected readonly delivery: DeliveryService,
    protected readonly rooms: RoomStateOperations,
    protected readonly role: (id: string) => RoleProfile,
    protected readonly store: Store,
    protected readonly dataDir: string,
    protected readonly dispatchWorkers: QueueWorkers,
  ) {}

  protected org(job: Job) { return this.rooms.current(job).taskState.organization!; }

  protected update(job: Job, patch: Partial<OrganizationState>, status?: RoomStatus, state?: Partial<TaskState>, event?: RoomEventInput) {
    const room = this.rooms.current(job);
    return this.rooms.change(room, status ?? room.status, { ...state, organization: { ...room.taskState.organization!, ...patch } }, event);
  }

  protected node(job: Job, tier: ExecutionNode["tier"], roleId: string, summary: string, parentId?: string) {
    const org = this.org(job);
    const previous = tier !== "subagent" && org.nodes.find((node) => node.tier === tier);
    if (previous) {
      this.setNode(job, previous.id, { status: "running", endedAt: undefined });
      return previous.id;
    }
    const node: ExecutionNode = { id: randomUUID(), parentId, tier, roleId, goal: summary, summary, startedAt: Date.now(), status: "running" };
    this.update(job, { nodes: [...org.nodes, node] });
    return node.id;
  }

  protected setNode(job: Job, id: string, patch: Partial<ExecutionNode>) {
    this.update(job, { nodes: this.org(job).nodes.map((node) => node.id === id ? { ...node, ...patch } : node) });
  }

  protected async inspect(job: Job, role: RoleProfile, prompt: string, options: TurnOptions, candidate?: GitSnapshot) {
    const room = this.rooms.current(job);

    const scene = candidate
      ? { repoRoot: this.repoRoot(job), head: candidate.head, tree: candidate.worktreeTree }
      : await this.delivery.scene(room);
    const copy = await createExperimentWorktree(scene.repoRoot, scene.head, scene.tree);
    try {
      const inspection: TurnOptions = { ...options, checkout: "private" };
      let checkedVerdict = false;
      const onAction = options.onAction;
      if (candidate && onAction) {
        inspection.checkAuditCandidate = async () => {
          await checkReviewCopy(copy.path, candidate);
          const state=this.rooms.current(job).taskState;
          const actual=await this.delivery.taskSnapshot(state.worktreePath);
          if (!actual || !equalSnapshot(candidate,actual)) throw new GitConflictError("审核期间候选已变化，请重新核验。");
        };
        inspection.onAction = async (action, checkTurn) => {
          const verdict = action.type === "submit_audit" || action.type === "accept_result";
          if (verdict) await checkReviewCopy(copy.path, candidate);
          checkTurn();
          const receipt = await onAction(action, checkTurn);
          checkedVerdict = verdict;
          return receipt;
        };
      }
      const result = await this.turns.runRole(job, role, copy.path, "edit", prompt, inspection);
      if (checkedVerdict && candidate) await checkReviewCopy(copy.path, candidate);
      return result;
    } finally {
      if (!job.unverified) await copy.cleanup();
    }
  }

  protected repoRoot(job: Job) {
    return this.delivery.taskWorkspace(this.rooms.current(job)).repoRoot;
  }

  protected async turn(job: Job, id: string, prompt: string, actions: ActionName[], cwd?: string,
    { mode = "edit", dialogue = false, candidate, auditEvidenceEventIds }:
      { mode?: "edit" | "readonly"; dialogue?: boolean; candidate?: GitSnapshot; auditEvidenceEventIds?: number[] } = {}): Promise<TurnOutcome> {
    const room = this.rooms.current(job);
    const org = room.taskState.organization!;
    const node = org.nodes.find((node) => node.id === id)!;
    const role = this.role(node.roleId);
    const taskKind = cwd ? "implementation" : actions.includes("submit_audit") ? "review" : "investigation";
    const worker: TurnOptions["worker"] = node.tier === "subagent"
      ? { nodeId: id, reworkOf: node.reworkOf, taskKind } : undefined;
    const corrections = org.steeringEventIds?.map((eventId) => this.store.roomEvents.getEvent(room.workspaceId, eventId)!.contentText);
    if (corrections?.length) {
      prompt += "\n\nOperator corrections, in order. Follow later instructions where they conflict. " +
        "Check retained changes against these constraints before reporting or approving.\n\n" + corrections.join("\n\n");
    }
    const astraRouting = node.tier === "astra" ? {
      redact: this.routingRedactor(role.id),
      saveExperience: (input: WorkerExperienceInput) => this.saveExperience(job, id, role.id, input),
    } : undefined;
    let action: OrganizationAction | undefined;
    let lastProgressAt = -Infinity;
    let lastProgress: string | undefined;
    const options: TurnOptions = {
      personalDialogue: dialogue,
      checkout: cwd && !dialogue && mode === "edit" ? "task" : undefined,
      tier: node.tier, nodeId: node.id, instanceId: node.tier === "subagent" || !cwd ? node.id : undefined, actions, worker, astraRouting,
      ...(auditEvidenceEventIds?.length && { auditEvidenceEventIds }),
      onAction: async (selected, checkTurn) => {
        this.rooms.current(job);
        if (selected.type === "begin_engineering") validateAcceptanceChecklist(selected.acceptance);
        if (selected.type === "explore") {
          for (const task of selected.tasks) this.poolRole(job, task.roleId);
        }
        if (selected.type === "submit_audit" && candidate) {
          const org = this.org(job);
          validateAuditItems({
            acceptance: org.engineering!.acceptance, items: selected.items, verdict: selected.verdict,
            context: { roomId: job.roomId, workspaceId: room.workspaceId, taskSourceEventId: job.sourceEventId,
              acceptanceRevision: org.engineering!.acceptanceRevision, candidate },
            store: this.store,
          });
        }
        const assigned = this.org(job).delegation;
        if (assigned && selected.type === "begin_engineering" && assigned.reviewerRoleId &&
            assigned.reviewerRoleId !== selected.reviewerRoleId) throw new Error("请使用用户指定的审查角色 " + assigned.reviewerRoleId);
        if (assigned && (selected.type === "report" || selected.type === "accept_result")) {
          this.checkDelegation(this.org(job), assigned, selected.type === "accept_result");
        }
        const receipt = selected.type === "assign_workers" ? await this.dispatchWorkers(job,id,selected.tasks,checkTurn) : undefined;
        action = selected;
        return receipt;
      },
      ...(node.workerStage === "running" && { onToolActivity: ({ title, kind, status }) => {
        const now = performance.now();
        if (now - lastProgressAt < 1_000) return;
        const label = (title || kind || "").replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 200);
        const progress = status ? `${label} (${status})` : label;
        if (!label || progress === lastProgress) return;
        this.setNode(job, id, { progress });
        lastProgressAt = now;
        lastProgress = progress;
      } }),
    };
    job.roleIds.add(role.id);
    if (cwd && options.checkout === "task" && node.worktree !== cwd) this.setNode(job, id, { worktree: cwd });
    try {
      const result = cwd ? await this.turns.runRole(job, role, cwd, mode, prompt, options) : await this.inspect(job, role, prompt, options, candidate);
      if (worker && node.workerTest) {
        const before = await snapshot(cwd!);
        const resultTest = await this.turns.execute(job, cwd!, node.workerTest);
        if (!equalSnapshot(before, await snapshot(cwd!))) throw new GitConflictError("Worker verification changed the worker snapshot");
        const room = this.rooms.current(job);
        const evidence = { command: node.workerTest, tree: before.worktreeTree,
          exitCode: resultTest.timedOut ? -1 : resultTest.code ?? -1, timedOut: resultTest.timedOut };
        const history: VerificationHistory = { exitCode: evidence.exitCode, nodes: [{ id, roleId: role.id }] };
        const summary = JSON.stringify([node.workerTest.command, ...node.workerTest.args]) + " exit=" + evidence.exitCode + "\n" + resultTest.output.slice(-8000);
        this.rooms.change(room, room.status, {}, system("test_result", summary, {
          ...resultTest, command: node.workerTest, tree: evidence.tree, nodeId: id, turnId: result.turnId,
          taskSourceEventId: job.sourceEventId, history, audience: "progress",
        }), () => this.store.workers.recordWorkerTest(result.turnId, evidence));
        if (evidence.exitCode !== 0) throw new Error("Independent worker check failed; output cannot satisfy a dependency");
      }
      return { text: result.text, action, turnId: result.turnId, throughEventId:result.throughEventId };
    } catch (error) {
      if (!node.workerStage && this.rooms.active(job)) this.setNode(job, id, { status: "failed", endedAt: Date.now(), summary: errorMessage(error) });
      throw error;
    }
  }

  protected routingRedactor(astraRoleId: string) {
    const roles = this.store.roles.listRoles();
    const own = roles.find(({ id }) => id === astraRoleId)!.rolePrompt.trim();
    const foreign = roles.filter(({ id }) => id !== astraRoleId).map(({ rolePrompt }) => rolePrompt.trim())
      .filter(prompt => prompt && prompt !== own).sort((a, b) => b.length - a.length);
    // Retained memory excerpts escape markup, while stored handoffs can contain JSON-escaped text.
    const variants = new Set(foreign.flatMap(prompt => [
      prompt, prompt.replaceAll("<", "&lt;"), JSON.stringify(prompt).slice(1, -1), encodeContext(prompt).slice(1, -1),
    ]));
    const omitted = "[role instructions omitted]";
    // Single-token labels can also be ordinary words in operator preferences and experience notes.
    const prose = [...variants].filter(prompt => /\s/u.test(prompt) || (prompt.length > 1 && /\p{P}/u.test(prompt)));
    return (text: string) => {
      if (variants.has(text.trim())) return omitted;
      text = text.replace(/("rolePrompt"\s*:\s*)"(?:\\.|[^"\\])*"/gu, '$1"' + omitted + '"');
      for (const prompt of prose) text = text.replaceAll(prompt, omitted);
      return text;
    };
  }

  protected workerEvidenceNode(job: Job, parentId: string, nodeId: string) {
    const node = this.org(job).nodes.find((entry) => entry.id === nodeId && entry.parentId === parentId && entry.tier === "subagent");
    if (!node || node.status === "running" || node.status === "waiting" || !this.store.workers.hasFinishedWorkerAttempt(job.roomId, nodeId)) {
      throw new Error("Select a finished worker node from this Astra task");
    }
    return node;
  }

  protected saveExperience(job: Job, parentId: string, astraRoleId: string, input: WorkerExperienceInput) {
    const room = this.rooms.current(job);
    const node = this.workerEvidenceNode(job, parentId, input.nodeId);
    const saved = this.store.workers.saveWorkerExperience(room.workspaceId, node.roleId, input.note, input.expectedRevision,
      { roomId: room.id, nodeId: node.id, astraRoleId });
    if (!saved) throw new Error("Worker experience changed. Use the latest revision on a subsequent turn.");
    return saved;
  }

  protected sources(job: Job, eventIds: number[]): number[] {
    const room = this.rooms.current(job);
    const latest = this.store.roomEvents.roomEventCursor(room.id);
    const ids = [...new Set(eventIds)];
    for (const id of ids) {
      const event = this.store.roomEvents.getEvent(room.workspaceId, id);
      if (!event || event.roomId !== room.id || id > latest || event.mandateEpoch > job.epoch) {
        throw new Error("Result evidence must reference an existing visible event in this room");
      }
    }
    return ids;
  }

  protected checkDelegation(org: OrganizationState, assigned: Delegation, accepting: boolean) {
    const missing = assigned.workerRoleIds.filter(id => !org.nodes.some(n =>
      n.roleId === id && n.planItemKey && n.workerStage === "merged" && n.commit));
    if (missing.length) throw new Error("须先用 assign_workers 派给指定角色并整合其提交：" + missing.join(", "));
    if (accepting && assigned.reviewerRoleId &&
        org.nodes.find(n => n.id === org.engineering?.audit?.nodeId)?.roleId !== assigned.reviewerRoleId) {
      throw new Error("验收缺少指定审查人的独立回执。");
    }
  }

  protected poolRole(job: Job, roleId: string) {
    const team = this.rooms.current(job).taskState.team!;
    const role = this.role(roleId);
    if (team.subagentRoleIds.length && !team.subagentRoleIds.includes(roleId)) {
      throw new Error("Choose a role in the execution pool");
    }
    return role;
  }

  protected parentWorktree(room: RoomRecord) {
    const repo = this.rooms.project(room).repoRoot;
    return roomTaskFileRoot(repo, this.dataDir, room.id, room.taskState.worktreePath!, room.taskState.taskBranch!);
  }

  protected childRef(roomId: string, nodeId: string) {
    return "refs/myharness/subtasks/" + roomId + "/" + nodeId;
  }

  protected async treeCommit(cwd: string, tree: string, parents: string[]) {
    return (await git(cwd, ["commit-tree", "--no-gpg-sign", tree, ...parents.flatMap((sha) => ["-p", sha]), "-m", "Straw subtask snapshot"])).trim();
  }
}
