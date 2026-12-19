import { randomUUID } from "node:crypto";
import { extractProposalOptions, proposalOptionDetail, resolveProposalOption,
  type OrganizationState, type ProposalApproval, type ProposalOption,
  type WorkProposedPayload, type delegationIntent } from "@myharness/shared";
import type { RoomEvent, RoomRecord, Store } from "../storage/store.js";
import type { DeliveryService } from "./delivery-service.js";
import { proposalEligible } from "./mainline-state.js";
import { conflict } from "./room-state.js";

export interface CurrentProposal {
  event: RoomEvent;
  plan: WorkProposedPayload;
  refs: number[];
  version: number;
  mainlineRevision?: number;
  options?: ProposalOption[];
}

// 房间现行方案是唯一短指令入口。只有尚未记录主线方案的旧房间才回查历史。
export class WorkProposals {
  constructor(private readonly store: Store, private readonly delivery: DeliveryService) {}

  current(room: RoomRecord): CurrentProposal | undefined {
    const { team, mainline, taskSourceEventId } = room.taskState;
    if (!team) return;
    const selected = mainline?.proposal;
    if (selected && selected.status !== "open") return;
    let event: RoomEvent | undefined;
    if (selected) {
      event = this.store.roomEvents.getEvent(room.workspaceId, selected.eventId);
    } else {
      const dialogue = this.store.roomEvents.dialogueProposal(room, team.astraRoleId);
      const formal = this.store.roomEvents.workProposal(room);
      event = dialogue && (!formal || dialogue.id > formal.id) ? dialogue : formal;
    }
    if (!proposalEligible(this.store, room, event, !selected || !!selected.options?.length)) return;
    const plan = (event.payload ?? {}) as WorkProposedPayload;
    const refs = new Set([event.id, ...(plan.sourceEventIds ?? [])]);
    if (plan.requestEventId) refs.add(plan.requestEventId);
    if (taskSourceEventId) refs.add(taskSourceEventId);
    return { event, plan, refs: [...refs], version: selected?.version ?? 1, mainlineRevision: mainline?.revision,
      options: plan.options ?? extractProposalOptions(event.contentText ?? "") };
  }

  async targets(room: RoomRecord, proposal: CurrentProposal, explicit?: string, selectedOptionId?: string) {
    const { event, plan, refs } = proposal;
    const option = selectedOptionId ? resolveProposalOption(proposal.options, selectedOptionId).option : undefined;
    if (selectedOptionId && !option) conflict("方案中没有这个选项，请重新核对。");
    // 多选项的正文仅用于展示。解析 Git 目标时只读选中项，不把其他选项当成指令。
    const multi = (proposal.options?.length ?? 0) > 1;
    const scope = option ? proposalOptionDetail(option) : multi ? "" : event.contentText ?? "";
    const requested = explicit ?? plan.worktree;
    let hints = scope;
    if (!requested && !multi && !option) {
      hints = this.store.roomEvents.contextHistory(room.id, event.id, refs)
        .filter(e => (event.kind !== "work_proposed" || refs.includes(e.id)) && !(e.payload as { externalHistory?: boolean })?.externalHistory)
        .map(e => e.contentText).join("\n");
    }
    const [known, bases] = await Promise.all([
      this.delivery.proposalTargets(room, requested, hints), this.delivery.branchBases(room),
    ]);
    // 早期提案误把要创建的名字写进 worktree。只有正文明确要求新建时才解释为新目标。
    const named = /(?:^|[，,；;。\s])(?:请|先|再)?(?:新建|创建|拉出|另开)\s*(?:一个|个)?(?:隔离|独立)?(?:新)?(?:分支|branch)\s*[:：]?\s*[\x60]?([\w.-]+\/[\w./-]+)/iu.exec(scope)?.[1];
    const newBranch = multi ? named : plan.newBranch ?? (named && (!plan.worktree || plan.worktree === named) ? named : undefined);
    const pinned = bases.filter(item => scope.includes(item.branch + "@" + item.head));
    const from = named && /(?:从|基于|from\s+)\s*[\x60]?([\w./-]+)/iu.exec(scope)?.[1];
    const baseBranch = explicit ?? from ?? plan.baseBranch ?? (newBranch && pinned.length === 1 ? pinned[0]!.branch :
      known.selected?.defaultBranch);
    return { ...known, bases, baseBranch, newBranch };
  }

  // 选择目标时只核对分支和提交。任务启动后再由原有交付服务创建工作树。
  async resolveTarget(room: RoomRecord, current: CurrentProposal | undefined, { worktree, approval, intent, selectedOptionId }: {
    worktree?: string; approval?: ProposalApproval; intent?: ReturnType<typeof delegationIntent>; selectedOptionId?: string;
  }) {
    let target: OrganizationState["target"];
    const targets = current ? await this.targets(room, current, worktree, selectedOptionId) : undefined;
    const desired = intent?.newBranch || targets?.newBranch;
    if (approval && desired && !approval.newBranch && !approval.useExisting) conflict("方案要求新建分支，请核对交付方式。");
    const create = approval ? approval.newBranch : desired ??
      (intent?.newBranch === "" ? "feat/task-" + randomUUID().slice(0, 8) : undefined);
    if (create) {
      const from = approval?.branch ?? intent?.baseBranch ?? targets?.baseBranch ??
        (!current ? (await this.delivery.proposalTargets(room,undefined,"")).selected?.defaultBranch : undefined);
      const base = (targets?.bases ?? await this.delivery.branchBases(room)).find(b => b.branch === from);
      if (!base) conflict("未找到唯一的起点，请明确指定本地基线分支。");
      target = await this.delivery.newTarget(room, create, base.branch, approval?.head ?? base.head);
    } else {
      const choices = targets ?? await this.delivery.proposalTargets(room, intent?.baseBranch, "");
      target = approval ? choices.targets.find(item => item.defaultBranch === approval.branch) : choices.selected;
      if (approval && approval.head !== target?.head) conflict("目标分支已变化，请重新核对执行基线。");
      if (!target) conflict(choices.targetIssue ?? "请选择目标工作树。");
    }
    const existing = this.delivery.taskWorkspace(room);
    if (room.taskState.worktreePath && (existing.repoRoot !== target.repoRoot || existing.defaultBranch !== target.defaultBranch)) {
      conflict("当前房间仍有另一目标的任务工作树，请先处理已保留的产出。");
    }
    return target;
  }
}
