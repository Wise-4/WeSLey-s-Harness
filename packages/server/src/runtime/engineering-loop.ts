import { randomUUID } from "node:crypto";
import { workerFeedbackSampleSize, type CommandSpec, type EngineeringAudit, type EngineeringResult, type EngineeringState, type GitSnapshot, type OrganizationState, type RoleProfile, type RoomStatus, type TaskState } from "@myharness/shared";
import { commitAudited, diff, equalSnapshot, git, GitConflictError, snapshot, temporaryDirectory } from "../git/git-guard.js";
import { workerSelectionEvidence } from "../storage/worker-attribution.js";
import type { Store } from "../storage/store.js";
import { auditItemsEvidenceVersion, checklistAcceptanceError, persistedAudit, validateAcceptanceChecklist, validateAuditItems } from "./acceptance.js";
import type { DeliveryService } from "./delivery-service.js";
import type { DirectTurn } from "./direct-turn.js";
import type { OrganizationAction } from "./mcp-actions.js";
import { bounded, OrganizationContext, type QueueWorkers, type VerificationHistory } from "./organization-context.js";
import { system, type RoomStateOperations } from "./room-state.js";
import { acpConfig, type TurnRunner } from "./turn-runner.js";
import type { Job } from "./turn-types.js";
import { encodeContext } from "./work-context.js";
import { readyAssignments } from "./work-plan.js";
import type { WorkerOrchestrator } from "./worker-orchestrator.js";

type Evidence = NonNullable<OrganizationState["evidence"]>;
type ActionName = OrganizationAction["type"];

const evidenceSnapshot = (evidence: Evidence): GitSnapshot =>
  ({ head: evidence.head, indexTree: evidence.indexTree, worktreeTree: evidence.tree });

export class EngineeringLoop extends OrganizationContext {
  constructor(turns: TurnRunner, delivery: DeliveryService, rooms: RoomStateOperations, role: (id: string) => RoleProfile,
    store: Store, dataDir: string, dispatchWorkers: QueueWorkers, private readonly direct: DirectTurn, private readonly workers: WorkerOrchestrator) {
    super(turns, delivery, rooms, role, store, dataDir, dispatchWorkers);
  }

  async run(job: Job) {
    const room = this.rooms.current(job);
    const org = room.taskState.organization!;
    if (org.engineering?.result) return this.finish(job, org.engineering.result.summary);
    if (org.target?.pendingCreation) {
      await this.delivery.createTarget(job, org.target);
      this.update(job, { target: { ...org.target, pendingCreation: undefined } });
    } else if (org.target) await this.delivery.validateTaskTarget(room);
    return this.runEngineering(job);
  }

  private engineering(job: Job): EngineeringState {
    return this.org(job).engineering!;
  }

  private setEngineering(job: Job, patch: Partial<EngineeringState>, changes: Partial<OrganizationState> = {}, status?: RoomStatus) {
    return this.update(job, { ...changes, engineering: { ...this.engineering(job), ...patch } }, status);
  }

  private newerMaterial(job: Job, through: number | undefined) {
    return (this.org(job).materialEventIds?.at(-1) ?? 0) > (through ?? 0);
  }

  private isAuthorizedTask(job: Job) {
    const room = this.rooms.current(job);
    const org = room.taskState.organization;
    const auth = room.taskState.mainline?.authorization;
    return (auth?.status === "active" && auth.taskSourceEventId === room.taskState.taskSourceEventId) ||
      (!auth && !!org?.conversationPlanEventId && !!room.taskState.taskSourceEventId);
  }

  private sameAuthorizedScope(job: Job, action: Extract<OrganizationAction, { type: "propose_work" }>) {
    const room = this.rooms.current(job);
    const org = room.taskState.organization;
    const normalize = (value: string | undefined) => (value ?? "").trim().replace(/\s+/gu, " ");
    const proposal = org?.conversationPlanEventId === undefined ? undefined
      : this.store.roomEvents.getEvent(room.workspaceId, org.conversationPlanEventId);
    const candidates = [org?.request, proposal?.contentText, room.taskState.mainline?.proposal?.title]
      .map(normalize).filter(Boolean);
    const summary = normalize(action.summary);
    if (candidates.some(value => summary === value || value.includes(summary) || summary.includes(value))) return true;
    return action.basedOnEventId !== undefined && action.basedOnEventId === org?.conversationPlanEventId;
  }

  private async astraRoster(job: Job, redact: (text: string) => string) {
    const room = this.rooms.current(job);
    const team = room.taskState.team!;
    const overrides = new Map(this.store.sessions.listRoomRoleSessions(room.id).map(({ roleId, override }) => [roleId, override]));
    const roles = await Promise.all(this.store.roles.listRoles().map(async role => {
      const { id, handle, routing } = role;
      const eligibleForAssignment = !team.subagentRoleIds.length || team.subagentRoleIds.includes(id);
      const override = overrides.get(id);
      // A different model can reject inherited speed or effort. Only compare explicit options in that case.
      const settings = override?.model && override.model !== role.model ? override : acpConfig(role, override);
      const card = { id, handle, model: settings.model ?? null, eligibleForAssignment,
        routing: routing && { ...routing, capabilityLabel: routing.capabilityLabel && redact(routing.capabilityLabel) } };
      if (!eligibleForAssignment) return card;
      const feedback = this.store.workers.workerFeedback(room.workspaceId, id);
      const evidence = await workerSelectionEvidence(role, settings, feedback);
      if (room.taskState.organization?.delegation?.workerRoleIds.length) evidence.implementationAdvice = undefined;
      return { ...card, ...evidence, experience: { ...feedback.experience, note: redact(feedback.experience.note) } };
    }));
    return JSON.stringify({ ...team, workerSampleLimit: workerFeedbackSampleSize, roles });
  }

  private async investigate(job: Job, parentId: string, tasks: Array<{ roleId: string; task: string }>) {
    const team = this.rooms.current(job).taskState.team!;
    const reports = await bounded(tasks, team.maxConcurrency, async ({ roleId, task }) => {
      const id = this.node(job, "subagent", roleId, task, parentId);
      const { text } = await this.turn(job, id, task, []);
      const summary = text.slice(0, 4000);
      this.setNode(job, id, { status: "completed", endedAt: Date.now(), summary });
      return { nodeId: id, roleId, summary };
    });
    this.update(job, { feedback: encodeContext(reports) });
  }

  private async runEngineering(job: Job) {
    const team = this.rooms.current(job).taskState.team!;
    if (!this.org(job).engineering) {
      this.update(job, { engineering: { stage: "understand", acceptance: [], acceptanceRevision: 0 } });
    }
    let astraThrough: number | undefined;
    for (;;) {
      const org = this.org(job);
      if (org.phase === "done" || org.phase === "decision") return;
      if (org.engineering!.publishing) {
        await this.publishAcceptedChange(job);
        continue;
      }
      if (org.engineering!.result) {
        this.finish(job, org.engineering!.result.summary);
        return;
      }
      const astra = this.node(job, "astra", team.astraRoleId, org.assignment?.goal ?? org.request);
      if (org.engineering!.stage === "verify") {
        const intent = org.engineering!.verificationIntent!;
        if (org.phase !== "review" || !org.evidence || !this.verificationEvent(job,org.evidence,org.engineering!.acceptanceRevision)) {
          await this.verify(job,astra,intent.test,intent.summary);
        }
        this.setEngineering(job, { stage: this.org(job).evidence!.exitCode === 0 ? "audit" : "implement", verificationIntent:undefined, audit:undefined });
        continue;
      }
      if (org.phase === "review") {
        await this.engineeringReview(job, astra);
        continue;
      }
      if (org.revisionLimitReview) {
        this.update(job, { phase: "review" });
        continue;
      }
      if (org.workerBatch || org.engineering!.stage === "implement" && readyAssignments(org.nodes).size) {
        if (!this.newerMaterial(job, astraThrough)) {
          if (org.workerBatch) await this.workers.runWorkerBatch(job, org.workerBatch, true);
          else await this.workers.activatePlannedBatch(job);
          continue;
        }
        // 只认 Astra 上次读到的材料，不能用并行子任务较新的游标替它确认。
        this.update(job, { feedback: "Read the new operator material before dispatching workers." });
      }
      const engine = this.engineering(job);
      const redact = this.routingRedactor(team.astraRoleId);
      const understanding = engine.stage === "understand";
      const authorized = this.isAuthorizedTask(job);
      const instructions = understanding
        ? "You are Astra, the engineering owner. Understand the operator's original goal and constraints, investigate causes, and propose or verify the smallest useful solution. Use the project tools within the operator's stated scope. A discussion or request for a plan is authorization to investigate. Use report with kind diagnosis or poc for an evidence-backed result, propose_work for a proposal awaiting authorization, or begin_engineering for authorized code changes. Do not turn a discussion into implementation. You may call explore for independent research." +
          (authorized ? " This task is already authorized. Do not call propose_work for the same scope; call begin_engineering with acceptance criteria and the requested reviewer instead." : "") +
          " When calling begin_engineering, freeze a short checklist as {item, stage} entries where stage is local, staging or prod. Make each item independently verifiable and separate the regression command from the final user artifacts. At least one local item is required; an all-staging/prod checklist is rejected before implementation. Local items are required for local acceptance; staging/prod items stay pending for later environments and are never verified locally. Keep the operator's original scope and exceptions; omit versions, commits and environment IDs because Straw binds them."
        : "You are Astra, the engineering owner. Implement the authorized acceptance criteria in this task worktree or delegate independent writing tasks. Assign one owner to shared interfaces and state changes, choose reviewers independently, and resolve ordinary engineering conflicts yourself. " +
          "Call assign_workers for missing delegated work. Once the required worker changes are integrated and the candidate is ready, call report with kind change and a regression command for the combined tree, even if the workers wrote every change. The daemon runs the command and starts the independent audit. " +
          "Every implementation turn must finish with an accepted Straw action. A plain-text progress update leaves the implementation paused. Use escalate_functional only for material product choices.";
      const prompt = [
        instructions,
        "Choose eligible workers by task fit, cost preferences and independent tests for the same task kind and configuration. Implementation advice only breaks ties after task fit and operator requirements. Unconfigured failures are availability evidence, not worker quality. Do not rank by wall time including queueing. Only delegate work that serves this request. Give the reason, dependencies, write ownership and regression check for each assignment. A separate instance of the same role can review or implement. If the operator requires a different model and none is available, surface that choice before proceeding.",
        "You also own the final answer. In the operator's language, summarize outcome, cause, evidence and remaining uncertainty in report or accept_result.",
        "For reusable findings include a concise lesson in the final diagnosis or POC report. Distinguish demonstrated causes from hypotheses.",
        await this.astraRoster(job, redact), org.request,
        org.delegation && "Mandatory operator assignment. Use begin_engineering with the requested reviewerRoleId, then assign_workers to every designated worker before reporting. Do not ask to approve again. " + encodeContext(org.delegation),
        org.target && "Git target is already bound by Straw. Do not create branches or change checkouts. " + encodeContext(org.target),
        org.assignment && encodeContext({
          background: redact(org.assignment.background), goal: redact(org.assignment.goal),
          constraints: org.assignment.constraints.map(redact), preferences: redact(org.assignment.preferences),
        }),
        encodeContext({ acceptance: engine.acceptance, acceptanceRevision: engine.acceptanceRevision }),
        org.feedback && redact(org.feedback),
      ].filter(Boolean).join("\n\n");
      const reviewed = org.diffReview?.opening;
      // A formal follow-up can still target an unmerged task. Let it inspect that scene without editing the retained candidate.
      const inspectTask = understanding && (org.delegation || org.conversationPlanEventId !== undefined || reviewed !== undefined ||
        !!this.rooms.current(job).taskState.worktreePath);
      const mustStart = org.delegation && org.delegation.workerRoleIds.length > 0;
      const awaitingAssignment = mustStart && !org.nodes.some(n => n.planItemKey);
      const response = understanding
        ? await this.turn(job, astra, prompt, mustStart ? ["begin_engineering", "explore", "escalate_functional"] :
          ["explore", "begin_engineering", "report", "propose_work", "escalate_functional"],
          inspectTask ? undefined : this.repoRoot(job), inspectTask ? { candidate: reviewed } : { dialogue: true })
        : awaitingAssignment
          ? await this.turn(job, astra, prompt, ["assign_workers", "explore", "escalate_functional"])
          : await this.edit(job, astra, prompt, ["assign_workers", "resolve_worker", "explore", "report", "escalate_functional"]);
      astraThrough = response.throughEventId;
      const action = response.action;
      if (!action) throw new Error("Astra must record a proposal, result, delegated task or product decision");
      if (action.type === "propose_work" && authorized && this.sameAuthorizedScope(job, action)) {
        const attempts = (this.org(job).reproposalAttempts ?? 0) + 1;
        if (attempts >= 2) throw new Error("Astra 重复提议已授权的范围，尚未实际实施。请检查模型响应后继续。");
        this.update(job, { reproposalAttempts: attempts,
          feedback: "This task is already authorized by the operator. Do not propose the same scope again; call begin_engineering with acceptance criteria." });
        continue;
      }
      if (["report", "propose_work", "begin_engineering", "assign_workers"].includes(action.type) && this.newerMaterial(job, astraThrough)) {
        this.update(job,{feedback:"New operator material arrived during this turn. Read the supplement and retained results before recording the next step. Do not repeat completed work."});
        continue;
      }
      if (action.type === "explore") await this.investigate(job, astra, action.tasks);
      else if (action.type === "begin_engineering") {
        if (!understanding || org.revisionLimitReview) throw new Error("This round has no authorization to begin implementation");
        validateAcceptanceChecklist(action.acceptance);
        this.poolRole(job, action.reviewerRoleId);
        this.setEngineering(job, {
          stage: "implement", acceptance: action.acceptance, acceptanceRevision: engine.acceptanceRevision + 1,
          reviewerRoleId: action.reviewerRoleId, audit: undefined,
        });
      } else if (action.type === "assign_workers") {
        const batch = this.org(job).workerBatch;
        if (batch) await this.workers.runWorkerBatch(job, batch, false);
      } else if (action.type === "resolve_worker") {
        await this.workers.resolveWorker(job,action.planItemKey,action.test);
      } else if (action.type === "propose_work") this.propose(job, action);
      else if (action.type === "escalate_functional") this.decision(job, action, "astra");
      else if (action.type === "report") {
        if (understanding) this.recordInvestigation(job, action);
        else {
          const pending = this.org(job).nodes.filter(n => n.planItemKey && n.workerStage !== "merged");
          if (pending.length) {
            this.update(job, { feedback: "Unfinished plan items must be integrated before reporting. Resolve any conflict in the parent worktree, then call resolve_worker with its planItemKey and verification. " +
              JSON.stringify(pending.map(n => [n.planItemKey,n.workerStage,n.dependsOn])) });
            continue;
          }
          if (action.kind && action.kind !== "change") throw new Error("An implementation worktree must be delivered as a verified change");
          const test = this.rooms.current(job).taskState.test ?? action.test;
          if (!test) throw new Error("Code changes require a real verification command");
          this.setEngineering(job, { stage:"verify", verificationIntent:{test,summary:action.summary}, audit:undefined });
        }
      }
    }
  }

  private propose(job: Job, action: Extract<OrganizationAction, { type: "propose_work" }>) {
    const org = this.org(job);
    const roleId = org.nodes.find(node => node.tier === "astra")?.roleId ?? this.rooms.current(job).taskState.team!.astraRoleId;
    const { applied } = this.direct.recordProposal(job, action, roleId!, "formal");
    if (!applied) {
      this.update(job, { feedback: "This proposal targets an older version. Keep it as history and continue with the current plan instead of replacing it." });
      return;
    }
    this.finish(job, action.summary);
  }

  private recordInvestigation(job: Job, action: Extract<OrganizationAction, { type: "report" }>) {
    if (action.kind !== "diagnosis" && action.kind !== "poc") throw new Error("An investigation report requires kind diagnosis or poc");
    if (!action.evidenceEventIds?.length || action.limitations === undefined) {
      throw new Error("A result requires event evidence and explicit limitations");
    }
    if (action.kind === "poc" && !action.experiment) throw new Error("A POC must record its expectation, observation and scope");
    const result: EngineeringResult = {
      kind: action.kind, summary: action.summary,
      evidenceEventIds: this.sources(job, action.evidenceEventIds), limitations: action.limitations,
      experiment: action.experiment, lesson: action.lesson, acceptedAt: Date.now(),
    };
    this.accepted(job, result);
  }

  private accepted(job: Job, result: EngineeringResult, state: Partial<TaskState> = {}, persist?: () => void) {
    const room = this.rooms.current(job);
    const org = this.org(job);
    this.rooms.change(room, "auditing", {
      ...state, organization: {
        ...org, phase: "astra",
        nodes: org.nodes.map(node => node.tier === "astra" ? {
          ...node, status: "completed", endedAt: Date.now(), summary: result.summary,
        } : node),
        engineering: { ...org.engineering!, stage: "communicate", publishing: undefined, result },
      },
    }, system("technical_result", result.summary, { ...result, acceptanceRevision: org.engineering!.acceptanceRevision, taskSourceEventId: job.sourceEventId }), persist);
  }

  private verificationEvent(job: Job, evidence: Evidence, acceptanceRevision: number) {
    return job.sourceEventId === undefined ? undefined :
      this.store.roomEvents.workVerificationEvent(job.roomId, job.sourceEventId, evidence.tree, acceptanceRevision, evidence.test,
        undefined, evidence.head, evidence.indexTree);
  }

  private async engineeringReview(job: Job, astra: string) {
    const org = this.org(job);
    const engine = this.engineering(job);
    const evidence = org.evidence;
    if (!evidence) {
      if (org.revisionLimitReview) this.revisionLimit(job, "There is no verified candidate to reconsider. Further changes need operator authorization.");
      else this.setEngineering(job, { stage: "implement", audit: undefined }, { phase: "astra" });
      return;
    }
    const room = this.rooms.current(job);
    const cwd = room.taskState.worktreePath!;
    const current = await snapshot(cwd);
    if (!equalSnapshot(current, evidenceSnapshot(evidence))) {
      if (org.revisionLimitReview) this.revisionLimit(job, "The candidate changed after verification. Authorize implementation to verify the current tree.");
      else this.setEngineering(job, { stage: "implement", audit: undefined }, {
        phase: "astra", evidence: undefined, feedback: "The verified tree changed. Verify the current candidate again.",
      });
      return;
    }
    const requested = room.taskState.test;
    if (requested && JSON.stringify(requested) !== JSON.stringify(evidence.test)) {
      await this.verify(job, astra, requested, org.feedback ?? org.request);
      this.setEngineering(job, { stage: "audit", audit: undefined });
      return;
    }
    if (evidence.exitCode !== 0) {
      if (org.revisionLimitReview) this.revisionLimit(job, "The regression command failed. Further implementation needs operator authorization.");
      else this.setEngineering(job, { stage: "implement", audit: undefined }, { phase: "astra" });
      return;
    }
    const reviewVerification = this.verificationEvent(job, evidence, engine.acceptanceRevision);
    if (!reviewVerification) {
      await this.verify(job, astra, evidence.test, org.feedback ?? org.request);
      this.setEngineering(job, { stage: "audit", audit: undefined });
      return;
    }

    if (engine.stage !== "accept" || !engine.audit) {
      const role = this.poolRole(job, engine.reviewerRoleId!);
      const reviewer = this.node(job, "subagent", role.id, "Independent acceptance review", astra);
      const patch = (await diff(cwd, room.taskState.baseCommitSha!, current)).patch;
      const prompt = [
        "You are an independent reviewer with a private checkout of the exact candidate below. You may run checks here. Keep temporary test artifacts outside the candidate tree or clean them up before submitting your verdict. Read the operator's original request and acceptance criteria before inspecting the code. Review functional behavior, unnecessary defensive code and performance. Cite concrete findings; mark missing performance comparisons unverified. A worker's own success claim is reference material. Use submit_audit to return a verdict and the evidence for each dimension. Product ambiguities may use escalate_functional.",
        org.request, encodeContext({ acceptance: engine.acceptance, acceptanceRevision: engine.acceptanceRevision,
          verificationEventId: reviewVerification.id, candidate: current.worktreeTree }),
        encodeContext(evidence), patch.slice(0, 48000),
        "The frozen checklist is provided above in order (index 0-based; plain strings are local items). For every item include submit_audit.items: {index, status: pending|passed|failed|shelved, observation}. A command exiting 0 only proves the command ran; inspect the actual exported files or user artifacts before passing an item. For every passed local item, explicitly cite at least one real successful test_result event ID in evidenceEventIds, such as the independent verification event #" + reviewVerification.id + " bound to this room, task, revision and candidate. Do not rely on this audit itself or omit evidence for a passed item. Staging and prod items cannot be passed or failed from local evidence and must not carry local receipts; mark them pending or shelved. A pass requires every local item passed with independent evidence.",
        "Required final step: call the active Straw submit_audit tool with verdict, summary, findings, coverage for functional, quality, performance (each with status and detail), and items for every frozen checklist item. Plain text alone leaves the task paused.",
      ].join("\n\n");
      const { action, throughEventId } = await this.turn(job, reviewer, prompt, ["submit_audit", "escalate_functional"], undefined,
        { candidate: current, auditEvidenceEventIds: [reviewVerification.id] });
      if (action?.type === "escalate_functional") {
        this.setEngineering(job, { stage: org.revisionLimitReview ? "audit" : "implement", audit: undefined });
        this.decision(job, action, org.revisionLimitReview ? "review" : "astra");
        return;
      }
      if (action?.type !== "submit_audit") throw new Error("The independent reviewer must submit its candidate-bound result");
      if (action.verdict === "pass" && (action.findings.length || action.coverage.functional.status !== "passed")) {
        throw new Error("A passing audit requires functional coverage and no unresolved findings");
      }
      if (this.newerMaterial(job,throughEventId)) {
        this.setNode(job,reviewer,{status:"completed",endedAt:Date.now(),summary:"New material arrived; review will be refreshed."});
        return;
      }
      const items = validateAuditItems({
        acceptance: engine.acceptance, items: action.items, verdict: action.verdict,
        context: { roomId: job.roomId, workspaceId: room.workspaceId, taskSourceEventId: job.sourceEventId,
          acceptanceRevision: engine.acceptanceRevision, candidate: current },
        store: this.store,
      });
      const audit: EngineeringAudit = {
        nodeId: reviewer, throughEventId, snapshot: current, acceptanceRevision: engine.acceptanceRevision,
        verdict: action.verdict, summary: action.summary, findings: action.findings, coverage: action.coverage,
        ...(items && { items }), environment: "local",
      };
      this.setNode(job, reviewer, { status: "completed", endedAt: Date.now(), summary: action.summary });
      const currentRoom = this.rooms.current(job);
      const currentOrg = this.org(job);
      this.rooms.appendWithState(currentRoom, currentRoom.status,
        system("work_audit", action.summary, { ...audit, taskSourceEventId: job.sourceEventId,
          ...(items && { itemsEvidenceVersion: auditItemsEvidenceVersion }) }),
        event => ({ organization: { ...currentOrg, engineering: { ...currentOrg.engineering!, stage: "accept",
          audit: items ? { ...audit, eventId: event.id } : audit } } }));
      return;
    }

    const stored = persistedAudit({ store: this.store, roomId: room.id, workspaceId: room.workspaceId,
      taskSourceEventId: job.sourceEventId, acceptanceRevision: engine.acceptanceRevision, candidate: current,
      audit: engine.audit });
    if (!stored) {
      if (job.sourceEventId === undefined) throw new Error("The independent review has no matching audit event");
      this.setEngineering(job, { stage: "audit", audit: undefined });
      return;
    }
    const { event: auditEvent, audit } = stored;
    if (this.newerMaterial(job,audit.throughEventId) || audit.acceptanceRevision !== engine.acceptanceRevision || !equalSnapshot(audit.snapshot, current)) {
      this.setEngineering(job, { stage: "audit", audit: undefined });
      return;
    }
    if (audit.verdict === "revise") {
      if (org.revisionCount >= 2 || org.revisionLimitReview) {
        this.setEngineering(job, { stage: "audit", audit: undefined });
        this.revisionLimit(job, "Independent review requires further changes. " + audit.summary);
      } else {
        this.setEngineering(job, { stage: "implement", audit: undefined }, {
          phase: "astra", revisionCount: org.revisionCount + 1, evidence: undefined,
          feedback: "Independent review requires changes. " + JSON.stringify(audit),
        });
      }
      return;
    }

    const checkAcceptance = () => checklistAcceptanceError({
      acceptance: engine.acceptance, audit, auditEventId: auditEvent.id, store: this.store,
      context: { roomId: job.roomId, workspaceId: room.workspaceId, taskSourceEventId: job.sourceEventId,
        acceptanceRevision: engine.acceptanceRevision, candidate: current },
    });
    // Older receipts can predate independent evidence. Re-audit them before asking Astra to accept.
    if (!stored.itemsEvidenceValidated && checkAcceptance()) {
      this.setEngineering(job, { stage: "audit", audit: undefined });
      return;
    }

    const prompt = [
      "You are Astra, responsible for the final engineering decision. The daemon ran the regression command and an independent session reviewed this exact candidate. Inspect their evidence and limitations. Accept using accept_result only when the original goal is met. Use escalate_functional for an unresolved product decision. Run any additional checks in your private checkout and leave the candidate tree intact for acceptance.",
      "Local checklist items must already be passed with evidence before acceptance. Staging and prod items remain pending for later environments and do not block local closure; never claim they were verified locally.",
      "In the operator's language give the outcome, cause, verified behavior and remaining uncertainties in the acceptance summary. The operator may read it directly.",
      "Include an evidence-based lesson in accept_result when useful, especially failed approaches, when the result stops applying and the next check.",
      org.request, encodeContext({ acceptance: engine.acceptance, acceptanceRevision: engine.acceptanceRevision }), encodeContext(evidence), encodeContext(audit),
    ].join("\n\n");
    const { action, throughEventId } = await this.turn(job, astra, prompt, ["accept_result", "escalate_functional"], undefined, { candidate: current });
    if (action?.type === "escalate_functional") {
      this.setEngineering(job, { stage: org.revisionLimitReview ? "audit" : "implement", audit: undefined });
      this.decision(job, action, org.revisionLimitReview ? "review" : "astra");
      return;
    }
    if (action?.type !== "accept_result") throw new Error("Astra must record the engineering acceptance");
    const actual = await snapshot(cwd);
    if (!equalSnapshot(actual, current)) throw new GitConflictError("The candidate changed during acceptance; verify it again");
    const checklistGap = checkAcceptance();
    if (checklistGap) throw new Error(checklistGap);
    const dispatchEventId = org.diffReview?.eventId;
    if (dispatchEventId !== undefined) {
      const base = this.store.diffReviews.diffReviewBaseHead(job.roomId, dispatchEventId);
      if (!base) throw new GitConflictError("找不到原交办提交，请核对批注。");
      await this.delivery.checkRemediationHistory(room, base, evidence.head);
    }
    const verification = this.verificationEvent(job, evidence, engine.acceptanceRevision);
    if (!verification) throw new Error("The accepted candidate has no matching verification event");
    if (this.newerMaterial(job,throughEventId) || this.newerMaterial(job,audit.throughEventId)) {
      this.setEngineering(job,{stage:"audit",audit:undefined});
      return;
    }
    this.setEngineering(job, { publishing: { summary: action.summary, lesson: action.lesson, snapshot: current, verificationEventId: verification.id,
      auditEventId: auditEvent.id, acceptanceRevision: engine.acceptanceRevision } });
    await this.publishAcceptedChange(job);
  }

  private async publishAcceptedChange(job: Job) {
    const org = this.org(job);
    const engine = this.engineering(job);
    if (org.delegation) this.checkDelegation(org, org.delegation, true);
    const intent = engine.publishing!;
    if (engine.acceptanceRevision !== intent.acceptanceRevision) throw new Error("Acceptance changed before publication");
    const current = this.rooms.current(job);
    const cwd = await this.parentWorktree(current);
    const ref = "refs/myharness/deliveries/" + current.id + "/" + job.sourceEventId + "-" + intent.acceptanceRevision;
    const found = (await git(cwd, ["rev-parse","--quiet","--verify", ref + "^{commit}"], { isolated:true }).catch((e: unknown) => {
      if ((e as {code?:number}).code === 1) return ""; throw e;
    })).trim();
    let sha: string;
    if (found) {
      const snap = await snapshot(cwd);
      const parent = (await git(cwd, ["rev-parse", found + "^"])).trim();
      if (parent !== intent.snapshot.head || snap.head !== found || snap.indexTree !== intent.snapshot.worktreeTree ||
        snap.worktreeTree !== intent.snapshot.worktreeTree) throw new GitConflictError("Published ref and worktree disagree; inspect the retained checkout before recovery");
      sha = found;
    } else {
      sha = await commitAudited(cwd, intent.snapshot, intent.summary.slice(0,240), current.taskState.taskBranch, () => {
        this.rooms.current(job); job.publishingCommit = true;
      }, ref);
    }
    const limitations = Object.entries(engine.audit!.coverage).filter(([, v]) => v.status === "unverified").map(([k,v]) => k + ": " + v.detail);
    const result: EngineeringResult = { kind: "change", summary: intent.summary, lesson: intent.lesson,
      evidenceEventIds: [intent.verificationEventId,intent.auditEventId], limitations, acceptedAt: Date.now(), snapshot: intent.snapshot, commit: sha };
    const dispatched = org.diffReview?.eventId;
    const { repoRoot, defaultBranch } = this.delivery.taskWorkspace(this.rooms.current(job));
    this.accepted(job, result, { lastAuditedTreeSha: intent.snapshot.worktreeTree, finalCommitSha: sha,
      deliveryTarget: { repoRoot, defaultBranch, baseBranch: org.target?.createdFrom ?? defaultBranch,
        proposalEventId: org.conversationPlanEventId, sourceEventId: job.sourceEventId } }, dispatched === undefined ? undefined :
      () => this.store.diffReviews.recordDiffRemediation(job.roomId, dispatched, intent.snapshot.worktreeTree, sha));
    job.publishingCommit = false;
  }

  private async edit(job: Job, id: string, prompt: string, actions: ActionName[]) {
    const review = this.org(job).diffReview;
    const opening = review?.opening;
    if (opening) await this.delivery.fileRoot(job.roomId, "task");
    const room = await this.delivery.ensureTaskWorktree(job);
    const cwd = room.taskState.worktreePath!;
    const before = await snapshot(cwd);
    if (opening && !equalSnapshot(opening, before)) throw new GitConflictError("任务工作树在批注交办后发生变化");
    this.update(job, opening ? { diffReview: { eventId: review.eventId } } : {}, "coding",
      { lastAuditedTreeSha: undefined, finalCommitSha: undefined, deliveryTarget: undefined, turnSnapshot: before });
    const result = await this.turn(job, id, prompt, actions, cwd);
    const after = await snapshot(cwd);
    await this.delivery.recordCheckpoint(job, this.org(job).nodes.find((node) => node.id === id)!.roleId, result.text, before, after);
    if (after.worktreeTree !== before.worktreeTree) {
      const changes = await diff(cwd, before.worktreeTree, after);
      this.setNode(job, id, { changes: changes.stat });
    }
    return result;
  }

  private async verify(job: Job, nodeId: string, test: CommandSpec, summary: string) {
    const room = this.rooms.current(job);
    const cwd = room.taskState.worktreePath!;
    const before = await snapshot(cwd);
    this.rooms.current(job);
    const result = await this.turns.execute(job, cwd, test);
    const after = await snapshot(cwd);
    if (!equalSnapshot(before, after)) throw new GitConflictError("Verification changed the task snapshot; review the changed files and rerun");
    const actual = await diff(cwd, room.taskState.baseCommitSha!, after);
    const exitCode = result.timedOut ? -1 : result.code ?? -1;
    const verification = JSON.stringify([test.command, ...test.args]) + " exit=" + exitCode + "\n" + result.output.slice(-8000);
    const evidence: Evidence = { head: after.head, indexTree: after.indexTree, tree: after.worktreeTree, files: actual.files, stat: actual.stat, exitCode, verification, test };
    const previous = this.org(job).evidence;
    const stalled = exitCode !== 0 && previous?.tree === evidence.tree && previous.exitCode === exitCode && previous.verification === verification;
    const org = this.org(job);
    const refId = randomUUID();
    const history: VerificationHistory = { refId, exitCode, nodes: [] };
    for (let node = org.nodes.find(({ id }) => id === nodeId); node; node = org.nodes.find(({ id }) => id === node?.parentId)) {
      history.nodes.push({ id: node.id, roleId: node.roleId });
    }
    await temporaryDirectory(async (hooksPath) => {
      const commit = await this.treeCommit(cwd, after.worktreeTree, [room.taskState.baseCommitSha!]);
      const ref = this.childRef(job.roomId, refId);
      this.rooms.current(job);
      await git(cwd, ["update-ref", ref, commit, ""], { hooksPath });
      try {
        this.update(job, { phase: exitCode === 0 || org.revisionLimitReview ? "review" : "astra", evidence,
          feedback: exitCode === 0 ? summary : "Regression failed. Fix the cause before reporting.\n" + verification }, "auditing",
          { lastTestCommand: JSON.stringify([test.command, ...test.args]), lastTestExitCode: exitCode },
          system("test_result", verification, { command: test, ...result, tree: evidence.tree, head: evidence.head,
            indexTree: evidence.indexTree, taskSourceEventId: job.sourceEventId, history,
            acceptanceRevision: org.engineering!.acceptanceRevision, audience: "progress",
          }));
      } catch (error) {
        await git(cwd, ["update-ref", "-d", ref, commit], { hooksPath }).catch(() => undefined);
        throw error;
      }
    });
    this.rooms.emit(job.roomId, "diff.updated", actual);
    if (stalled) throw new Error("Regression failed twice on the same unchanged tree; inspect the verification result before resuming");
  }

  private revisionLimit(job: Job, question: string) {
    this.decision(job, { question,
      options: [{ id: "revise", label: "Authorize another engineering revision" }, { id: "review", label: "Reconsider the verified delivery" }],
    }, "review", "revision_limit");
  }

  private decision(job: Job, card: { question: string; options: { id: string; label: string }[] }, resumePhase: OrganizationState["resumePhase"], kind: "functional" | "revision_limit" = "functional") {
    const decision = { id: randomUUID(), kind, question: card.question, options: card.options };
    const org = this.org(job);
    const nodes = org.nodes.map((node) => node.status === "running" ? { ...node, status: "waiting" as const } : node);
    this.update(job, { phase: "decision", decision, resumePhase, nodes }, "awaiting_approval",
      undefined, system("decision_requested", decision.question, { ...decision, taskSourceEventId: job.sourceEventId }));
  }

  private finish(job: Job, summary: string) {
    const org = this.org(job);
    const result = org.engineering?.result;
    const briefing = { summary, files: org.evidence?.files ?? [], verification: org.evidence?.verification ?? "" };
    const nodes = org.nodes.map((node) => node.status === "running"
      ? { ...node, status: "completed" as const, endedAt: Date.now(), summary } : node);
    const team = this.rooms.current(job).taskState.team!;
    this.update(job, { phase: "done", nodes, briefing }, "idle", undefined, system("briefing", summary, {
      ...briefing, taskSourceEventId: job.sourceEventId, authorRoleId: team.astraRoleId, technical: true,
      ...(result && {
        technicalResultEventId: this.store.roomEvents.acceptedEventId(job.roomId, job.sourceEventId!, result.acceptedAt),
        limitations: result.limitations, evidenceEventIds: result.evidenceEventIds,
        commit: result.commit, tree: result.snapshot?.worktreeTree,
      }),
    }));
  }
}
