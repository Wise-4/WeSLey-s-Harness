import { acceptanceStageLabels, type AcceptanceFileView, type AcceptanceStageSummary, type EngineeringResult,
  type RoleProfile, type RoomAcceptanceView } from "@myharness/shared";
import type { RoomDetail } from "../shared/types.js";
import { latestTool, liveStatus } from "./work-progress.js";
import { isCsvPath, type ParsedCsv } from "./delivery-csv.js";

export type Tone = "good" | "warning" | "danger" | "muted";
export type FileEligibility =
  | { state: "eligible"; taskSourceEventId: number; revision: number; candidate: string; files: string[]; csvFiles: string[] }
  | { state: "no-task" | "no-project" | "no-checklist" | "not-accepted" | "not-change" | "stale" | "no-evidence" | "no-files"; message: string };
export type FileLoadState =
  | { key: string; status: "loading" }
  | { key: string; status: "error"; message: string; statusCode?: number }
  | { key: string; status: "loaded"; view: AcceptanceFileView };

export const MAX_VISIBLE_FILES = 8;
export const verdictLabels = { agree: "同意", disagree: "异议", uncertain: "存疑" } as const;
export const resolutionLabels = { adopt: "已采纳", reject: "已驳回", insufficient: "证据不足" } as const;
export const coverageLabels = { functional: "功能", quality: "工程质量", performance: "性能" } as const;
export const coverageStatusLabels = { passed: "已通过", not_applicable: "不适用", unverified: "未验证" } as const;
export const fallbackTitles: Record<Exclude<FileEligibility["state"], "eligible">, string> = {
  "no-task": "尚无交付任务",
  "no-project": "未关联项目",
  "no-checklist": "暂无验收清单",
  "not-accepted": "尚未验收",
  "not-change": "本轮不是代码改动",
  stale: "当前交付已过期",
  "no-evidence": "缺少验证记录",
  "no-files": "没有改动文件",
};

export function firstLine(text?: string, fallback = ""): string {
  if (!text) return fallback;
  const line = text.trimStart().split(/\r?\n/u, 1)[0] ?? "";
  if (!line) return fallback;
  return line.length > 110 ? line.slice(0, 110) + "…" : line;
}

export function shortHash(value?: string): string {
  return value ? value.slice(0, 9) : "—";
}

export function roleLabel(roles: RoleProfile[], roleId?: string): string {
  const role = roles.find((item) => item.id === roleId);
  return role?.displayName ?? role?.handle ?? "角色";
}

export function formatCommand(command?: { command: string; args: string[] }): string {
  if (!command) return "未记录";
  return [command.command, ...command.args].join(" ");
}

export function eolLabel(eol: ParsedCsv["eol"]): string {
  return eol === "crlf" ? "CRLF" : eol === "lf" ? "LF" : eol === "cr" ? "CR" : "无换行";
}

export function stageTone(stage: AcceptanceStageSummary): Tone {
  if (stage.stage !== "local") return stage.pending > 0 || stage.shelved > 0 ? "warning" : "muted";
  if (stage.failed > 0) return "danger";
  if (stage.total > 0 && stage.passed === stage.total) return "good";
  if (stage.pending > 0 || stage.shelved > 0) return "warning";
  return "muted";
}

export function stageText(stage: AcceptanceStageSummary): string {
  const label = acceptanceStageLabels[stage.stage];
  if (stage.stage !== "local") {
    const parts: string[] = [];
    if (stage.pending) parts.push(`${stage.pending} 待验`);
    if (stage.shelved) parts.push(`${stage.shelved} 搁置`);
    return `${label} ${parts.length ? parts.join(" · ") : "待验"}`;
  }
  if (stage.failed > 0) {
    return `${label} ${stage.passed}/${stage.total} 通过 · ${stage.failed} 失败`;
  }
  if (stage.total > 0 && stage.passed === stage.total) return `${label} ${stage.passed}/${stage.total} 通过`;
  const parts = [`${stage.passed}/${stage.total} 通过`];
  if (stage.pending) parts.push(`${stage.pending} 待验`);
  if (stage.shelved) parts.push(`${stage.shelved} 搁置`);
  return `${label} ${parts.join(" · ")}`;
}

export function overallStatus(acceptance: RoomAcceptanceView | undefined, result: EngineeringResult | undefined, finalCommitSha?: string): { tone: Tone; text: string } {
  if (!acceptance) return { tone: "muted", text: "暂无验收清单" };
  if (acceptance.summary.blocked) return { tone: "warning", text: acceptance.summary.gap ? `验收未完成 · ${acceptance.summary.gap}` : "验收未完成" };
  if (!acceptance.structured) return { tone: "muted", text: "旧版验收记录" };
  if (acceptance.summary.localTotal > 0 && acceptance.summary.localPassed === acceptance.summary.localTotal) {
    const acceptedChange = result?.kind === "change" && !!result.commit && result.commit === finalCommitSha;
    return acceptedChange
      ? { tone: "good", text: "本地验收通过" }
      : { tone: "muted", text: "本地检查通过 · 待验收结案" };
  }
  return { tone: "muted", text: "验收记录待核对" };
}

export function pendingDecision(room: RoomDetail): { title: string; detail?: string } | undefined {
  const org = room.taskState.organization;
  const decision = org?.decision;
  if (decision) return { title: decision.question, detail: decision.options.map((option) => option.label).join(" · ") };
  const mainline = room.taskState.mainline;
  const check = mainline?.pendingConditional;
  if (room.mainlineView?.needsDecision) {
    if (check?.status === "blocked") return { title: "执行前提未满足", detail: check.premises.join("；") };
    if (mainline?.proposal?.status === "open") return { title: mainline.proposal.title, detail: mainline.proposal.unresolved?.join("；") };
    return { title: "当前有事项需要你决定", detail: "请在原进展面板查看并处理。" };
  }
  if (room.status === "awaiting_approval") return { title: "等待你确认", detail: "请在原进展面板查看当前事项。" };
  if (room.taskState.processCheck || room.status === "needs_check") {
    return { title: "进程需要复检", detail: room.taskState.processCheck?.pauseReason?.split("\nACP stderr:")[0] };
  }
  return undefined;
}

export function actorItems(room: RoomDetail, roles: RoleProfile[]) {
  const org = room.taskState.organization;
  const items: Array<{ key: string; roleId?: string; label: string; status: string }> = [];
  const seenRoles = new Set<string>();
  for (const turn of room.liveTurns ?? []) {
    const role = roles.find((item) => item.id === turn.roleId);
    items.push({ key: "turn:" + turn.turnId, roleId: turn.roleId, label: role?.displayName ?? role?.handle ?? "角色",
      status: liveStatus(turn, latestTool(turn)) });
    seenRoles.add(turn.roleId);
  }
  for (const roleId of room.activeRoleIds ?? []) {
    if (seenRoles.has(roleId)) continue;
    const role = roles.find((item) => item.id === roleId);
    items.push({ key: "active:" + roleId, roleId, label: role?.displayName ?? role?.handle ?? "角色", status: "运行中" });
    seenRoles.add(roleId);
  }
  for (const node of org?.nodes ?? []) {
    if (node.status !== "running" && node.status !== "waiting") continue;
    if (node.status === "running" && seenRoles.has(node.roleId)) continue;
    const role = roles.find((item) => item.id === node.roleId);
    items.push({ key: "node:" + node.id, roleId: node.roleId, label: role?.displayName ?? role?.handle ?? "角色",
      status: (node.status === "running" ? "运行中" : "等待中") + (node.goal ? " · " + firstLine(node.goal) : "") });
  }
  for (const queued of room.queue ?? []) {
    const names = queued.roleIds.map((id) => roleLabel(roles, id)).join("、");
    items.push({ key: "queue:" + queued.id, label: names || "排队中", status: "排队 · " + firstLine(queued.text) });
  }
  return items;
}

export function sourceLinks(room: RoomDetail, acceptance?: RoomAcceptanceView, auditEventId?: number) {
  const org = room.taskState.organization;
  const mainline = room.taskState.mainline;
  const links: Array<{ id: number; label: string }> = [];
  const add = (id: number | undefined, label: string) => {
    if (id === undefined || !Number.isInteger(id) || links.some((link) => link.id === id)) return;
    links.push({ id, label });
  };
  add(room.taskState.taskSourceEventId, "原始委托");
  add(org?.conversationPlanEventId ?? mainline?.proposal?.eventId ?? mainline?.goal?.sourceEventId, "当前方案");
  const result = org?.engineering?.result;
  if (result) {
    const isChange = result.kind === "change" && !!result.commit;
    result.evidenceEventIds.forEach((id, index) => add(id,
      isChange && index < 2 ? (index === 0 ? "回归验证" : "独立审查") : `证据 #${index + 1}`));
  }
  add(auditEventId, "审查原件");
  for (const row of acceptance?.rows ?? []) {
    for (const id of row.evidenceEventIds) add(id, `清单证据 #${id}`);
    add(row.observationEventId, "审查观测");
  }
  return links.slice(0, 8);
}

export function fileEligibility(room: RoomDetail): FileEligibility {
  const org = room.taskState.organization;
  const engine = org?.engineering;
  const acceptance = room.mainlineView?.acceptance;
  const result = engine?.result;
  const evidence = org?.evidence;
  const hasProject = !!(room.projectRoot || org?.target?.repoRoot || room.taskState.deliveryTarget?.repoRoot || room.taskState.worktreePath);
  if (!org && !acceptance) return { state: "no-task", message: "当前房间还没有可验收的交付任务。" };
  if (!acceptance || acceptance.rows.length === 0) return { state: "no-checklist", message: "当前任务还没有冻结验收清单。" };
  if (!hasProject && !room.taskState.deliveredTaskSha) return { state: "no-project", message: "当前房间没有关联项目，不能读取验收文件。" };
  if (evidence && !acceptance.candidate) return { state: "stale", message: "工作树已恢复，请重新验证当前文件。" };
  if (!result) return { state: "not-accepted", message: "本轮还没有已验收结果。" };
  if (result.kind !== "change") return { state: "not-change", message: "本轮结论不是代码改动，没有可对照的交付文件。" };
  const finalCommit = room.taskState.finalCommitSha;
  if (!result.commit || !finalCommit || result.commit !== finalCommit || result.snapshot?.worktreeTree !== room.taskState.lastAuditedTreeSha) {
    return { state: "stale", message: "当前最终提交与已验收结果不一致，旧文件预览已停用。" };
  }
  if (acceptance.summary.blocked) return { state: "not-accepted", message: "当前清单未通过，暂时无法查看已验收文件。" };
  const taskSourceEventId = room.taskState.taskSourceEventId;
  if (taskSourceEventId === undefined || !Number.isInteger(taskSourceEventId) || !Number.isInteger(acceptance.revision) || !acceptance.candidate) {
    return { state: "stale", message: "验收版本缺少任务、修订或候选标识。" };
  }
  if (!evidence) return { state: "no-evidence", message: "当前候选没有完整的验证记录。" };
  const snapshot = result.snapshot;
  if (!snapshot || snapshot.worktreeTree !== acceptance.candidate || snapshot.worktreeTree !== evidence.tree ||
      snapshot.head !== evidence.head || snapshot.indexTree !== evidence.indexTree) {
    return { state: "stale", message: "候选、提交与验证工作树未完整匹配，文件预览已停用。" };
  }
  if (engine?.acceptanceRevision !== undefined && engine.acceptanceRevision !== acceptance.revision) {
    return { state: "stale", message: "验收修订已变化，请刷新后再查看文件。" };
  }
  const files = [...new Set(evidence.files.filter((path) => typeof path === "string" && path.length > 0))];
  if (files.length === 0) return { state: "no-files", message: "验证记录没有改动文件清单。" };
  return { state: "eligible", taskSourceEventId, revision: acceptance.revision, candidate: acceptance.candidate,
    files, csvFiles: files.filter(isCsvPath) };
}

export function matchesFileRequest(view: AcceptanceFileView, request: { taskSourceEventId: number; revision: number; candidate: string; path: string }): boolean {
  if (view.taskSourceEventId !== request.taskSourceEventId || view.revision !== request.revision || view.path !== request.path) return false;
  if (!view.current || view.current.tree !== request.candidate || typeof view.current.text !== "string" || !Number.isInteger(view.current.eventId)) return false;
  if (view.previous && (typeof view.previous.tree !== "string" || typeof view.previous.text !== "string" || !Number.isInteger(view.previous.eventId))) return false;
  return true;
}

export function fileErrorText(message: string, statusCode?: number): string {
  if (statusCode === 415) return message.includes("LFS") ? "Git 仅保存了 LFS 指针，无法预览 CSV。" : "文件无法按 UTF-8 CSV 显示。";
  if (statusCode === 413) return "文件超过服务端预览上限。";
  if (statusCode === 404) return "当前验证树没有该文件，或验收版本已变化。";
  if (statusCode === 409) return "验收候选或修订已变化，请重新查看。";
  if (statusCode === 403) return "没有读取该文件的权限。";
  return message || "读取失败，请重试。";
}

export function downloadName(path: string, tree: string, version: "current" | "previous"): string {
  const base = path.split("/").pop() || "acceptance-file";
  const stem = base.replace(/\.csv$/iu, "");
  const safeStem = stem.replace(/[\\/:*?"<>|]+/gu, "_") || "acceptance-file";
  return `${safeStem}-${tree.slice(0, 8)}-${version === "previous" ? "previous" : "current"}.csv`;
}
