import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { branchNameIssue, type OrganizationState } from "@myharness/shared";
import { addBranchWorktree, checkNoGitOperation, git, GitConflictError, registeredWorktrees, temporaryDirectory,
  worktreeHasUnprotectedChanges } from "../git/git-guard.js";
import { deliveryPreflight as inspectDeliveryPreflight, type DeliveryHeads } from "../git/delivery.js";
import { HttpError } from "../errors.js";
import type { RoomRecord } from "../storage/store.js";
import { conflict, type RoomStateOperations } from "./room-state.js";
import type { Job } from "./turn-types.js";
import type { RoomEventStore } from "../storage/room-event-store.js";

export interface DeliveryTargetContext {
  store: Pick<RoomEventStore, "getEvent">;
  dataDir: string;
  room: Pick<RoomStateOperations, "current" | "getRoom" | "project" | "projectWorkspace">;
}

export async function branchBases(room: RoomRecord, roomOps: Pick<RoomStateOperations, "project">) {
  const output = await git(roomOps.project(room).repoRoot,
    ["for-each-ref", "--format=%(refname:strip=2)%00%(objectname)", "refs/heads"], { isolated: true });
  return output.split(/\r?\n/u).flatMap(line => {
    const [branch, head] = line.split("\0");
    return branch && head && !branch.startsWith("feat/myharness-") ? [{branch,head}] : [];
  });
}

export async function newTarget(room: RoomRecord, name: string, from: string, head: string, ctx: DeliveryTargetContext) {
  const issue = branchNameIssue(name);
  if (issue) throw new HttpError(400, issue);
  const root = ctx.room.project(room).repoRoot;
  await git(root, ["check-ref-format", "refs/heads/" + name], { isolated: true })
    .catch(() => { throw new HttpError(400, "无效的新分支名称"); });
  const bases = await branchBases(room, ctx.room);
  if (bases.find(item => item.branch === from)?.head !== head) conflict("起点已变化，请刷新并核对分支。");
  if (bases.some(item => item.branch === name || item.branch.startsWith(name + "/") || name.startsWith(item.branch + "/"))) {
    conflict("新分支与已有分支重名或路径冲突。请选择其他名称。");
  }
  return { repoRoot: join(await realpath(ctx.dataDir), "branches", randomUUID()), defaultBranch:name,
    head, createdFrom:from, pendingCreation:true };
}

// 目标在接受请求的事务中先落库，重复请求不会再拉分支。中断后只接管同路径、同引用、同提交的检出。
export async function createTarget(job: Job, target: NonNullable<OrganizationState["target"]>, ctx: DeliveryTargetContext) {
  const room = ctx.room.current(job);
  const root = ctx.room.project(room).repoRoot;
  const existing = (await registeredWorktrees(root)).find(entry => entry.path === target.repoRoot);
  if (!existing) {
    const base = (await branchBases(room, ctx.room)).find(b => b.branch === target.createdFrom);
    if (!base || base.head !== target.head) conflict("创建工作树前基线已改变，未创建分支。");
    ctx.room.current(job);
    await addBranchWorktree(root, target.repoRoot, target.defaultBranch, base.head);
  }
  await validateTaskTarget(room, target, ctx.room);
}

export async function proposalTargets(room: RoomRecord, requested: string | undefined, hints: string,
  roomOps: Pick<RoomStateOperations, "projectWorkspace">) {
  const workspace = roomOps.projectWorkspace(room);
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

export async function validateTaskTarget(room: RoomRecord, target: NonNullable<OrganizationState["target"]> | undefined,
  roomOps: Pick<RoomStateOperations, "project">): Promise<void> {
  if (!target) return;
  const { repoRoot } = roomOps.project(room);
  const entries = await registeredWorktrees(repoRoot);
  const entry = entries.find(item => item.path === target.repoRoot);
  if (!entry || entry.blocked || entry.ref !== "refs/heads/" + target.defaultBranch) {
    conflict("当前任务的目标工作树已换分支或不可用：" + target.repoRoot);
  }
  if (!room.taskState.worktreePath && target.head && entry.head !== target.head) {
    conflict("目标分支已有新提交，请重新核对方案基线。");
  }
}

export function deliveryTask(room: RoomRecord) {
  const { taskBranch, finalCommitSha, lastAuditedTreeSha } = room.taskState;
  if (!taskBranch || !finalCommitSha || !lastAuditedTreeSha || !taskBranch.startsWith("feat/myharness-" + room.id + "-")) {
    conflict("Room has no audited task commit to deliver");
  }
  return { taskBranch, finalCommitSha, lastAuditedTreeSha };
}

export async function deliveryWorkspace(room: RoomRecord, ctx: DeliveryTargetContext) {
  const workspace = ctx.room.projectWorkspace(room);
  const target = room.taskState.deliveryTarget ?? room.taskState.organization?.target;
  if (!target) return workspace;
  const { repoRoot, defaultBranch } = target;
  await validateTaskTarget(room, { repoRoot, defaultBranch }, ctx.room);
  return { ...workspace, repoRoot, defaultBranch };
}

export async function deliveryPreflight(roomId: string, ctx: DeliveryTargetContext) {
  const room = ctx.room.getRoom(roomId);
  try {
    const workspace = await deliveryWorkspace(room, ctx);
    const preview = await inspectDeliveryPreflight(workspace, deliveryTask(room));
    const { baseCommitSha: baseHead, deliveryTarget, organization, deliveredTaskSha } = room.taskState;
    const originalBranch = deliveryTarget?.originalBranch ?? preview.defaultBranch;
    // 最新一次对话可以与待交付提交无关。仅用原任务的提案和起点解释交付目标。
    const owner = organization?.engineering?.result?.commit === preview.taskHead ? organization : undefined;
    const proposalId = deliveryTarget?.proposalEventId ?? owner?.conversationPlanEventId;
    const plan = proposalId ? ctx.store.getEvent(room.workspaceId,proposalId)?.payload as
      {newBranch?:string; worktree?:string} | undefined : undefined;
    const proposedBranch = plan?.newBranch ?? (plan?.worktree && !branchNameIssue(plan.worktree) ? plan.worktree : undefined);
    const alternatives: {branch:string;checkedOut:boolean}[] = [];
    if (baseHead === preview.defaultHead && deliveredTaskSha !== preview.taskHead && preview.mode === "fast_forward") {
      const [branches, trees] = await Promise.all([branchBases(room, ctx.room),registeredWorktrees(workspace.repoRoot)]);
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

export async function prepareDeliveryTarget(room: RoomRecord,
  input: DeliveryHeads & {branch:string;expectedBranch:string}, ctx: DeliveryTargetContext) {
  const preview = await deliveryPreflight(room.id, ctx);
  const {branch} = input;
  const choice = preview.alternatives.find(item=>item.branch===branch);
  if (!choice || preview.defaultBranch!==input.expectedBranch || preview.targetVersion!==input.expectedTargetVersion ||
      preview.defaultHead!==input.expectedDefaultHead || preview.taskHead!==input.expectedTaskHead)
    conflict("交付目标或起点已变化，请重新预检。");
  const root = ctx.room.project(room).repoRoot;
  const ref = "refs/heads/" + branch;
  let entry = (await registeredWorktrees(root)).find(tree=>tree.ref===ref);
  if (!entry && !choice.checkedOut) {
    const path = join(await realpath(ctx.dataDir),"branches",randomUUID());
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
  const task = deliveryTask(room);
  const next = await inspectDeliveryPreflight({...ctx.room.projectWorkspace(room),...target},task);
  if (next.mode!=="fast_forward" || next.defaultHead!==preview.baseHead || next.taskHead!==preview.taskHead)
    conflict("新目标需要重新验证，未改变原交付目标。");
  await validateTaskTarget(room, target, ctx.room);
  return { target, preview, next, branch };
}
