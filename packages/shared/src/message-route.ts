import type { ContinueTarget, CoordinationFields, MessageImageInput, MessageIntent, PlanApproval, RoleProfile, RoomStatus, TaskState } from "./index.js";
import { findRoleMentions, maskRoleMentionCode, normalizeRoleHandle, roleHandlePattern } from "./mentions.js";

export interface MessageRouteInput extends CoordinationFields {
  text: string;
  attachments?: ReadonlyArray<Pick<MessageImageInput, "name">>;
  intent?: MessageIntent;
  roleHandle?: string;
  auditHandle?: string;
  planApproval?: PlanApproval;
  continueAction?: ContinueTarget["action"];
  reviewTaskHead?: string;
}

export interface MessageRouteContext {
  status: RoomStatus;
  taskState: Pick<TaskState, "mandateEpoch" | "pendingPlan" | "writerRoleId" | "auditRoleId" | "activeWriterRoleId" |
    "taskBranch" | "worktreePath" | "finalCommitSha" | "leaderRoleId" | "leaderAutoApprove" | "toolPolicy">;
  continueTarget?: ContinueTarget;
  hasActiveJob?: boolean;
  activeRoleIds?: readonly string[];
}

type InvalidRoute = { kind: "invalid"; status: 400 | 409; message: string; reason?: "review_requires_start" | "review_stale" };
type CoordinationRoute = {
  kind: "coordinate";
  coordinatorRoleId: string;
  reviewerRoleIds: string[];
  writerRoleId?: string;
  auditRoleId?: string;
  planApproval: PlanApproval;
};

export type MessageRoutePreview = InvalidRoute | CoordinationRoute
  | { kind: "note" }
  | { kind: "leader"; leaderRoleId: string; planApproval: PlanApproval }
  | { kind: "discuss"; roleIds: string[] }
  | { kind: "side_discuss"; roleIds: string[] }
  | { kind: "queue"; roleIds: string[] }
  | { kind: "stop_writer"; writerRoleId: string }
  | { kind: "start"; writerRoleId: string; auditRoleId: string }
  | { kind: "interrupt"; reviewerRoleId: string; autoContinue: boolean }
  | { kind: "continue"; target: ContinueTarget }
  | { kind: "delegate_plan"; sourceEventId: number; constraints: string[] };

const stopWriter = /^(?:请\s*|please\s+)?(?:停止|暂停|停下|stop)\s*(?:当前\s*)?(?:写手|writer)[。!！.]?$/iu;
const addressedStop = new RegExp("^(?:(?:停止|暂停|停下|stop)\\s*@" + roleHandlePattern + "|@" +
  roleHandlePattern + "[\\s,，:：]*(?:停止|暂停|停下|stop))[。!！.]?$", "iu");

const running = new Set<RoomStatus>(["discussing", "coding", "auditing", "stopping"]);
const resumable = new Set<RoomStatus>(["paused", "interrupted_on_restart", "awaiting_approval"]);
const invalid = (message: string, status: 400 | 409 = 400, reason?: InvalidRoute["reason"]): InvalidRoute =>
  ({ kind: "invalid", status, message, ...(reason && { reason }) });
const matchingRole = (handle: string, roles: readonly RoleProfile[]) =>
  roles.find((item) => item.handle === normalizeRoleHandle(handle));

const courtesy = "(?:(?:可以|好的?|行|没问题|同意|麻烦|拜托|请)[\\s,，。:：]*)*";
const address = "@" + roleHandlePattern + "[\\s,，:：]*";
const delegationVerb = "(?:指挥|安排|指派|委派|让|叫|交给)";
const grantPrefix = "(?:可以放权|可放权)[\\s，,。；:：]+";
const leadingGrant = new RegExp("^" + grantPrefix, "u");
const leadingMentions = new RegExp("^" + courtesy + "(?:" + address + ")+", "iu");
const leadAddress = "^" + courtesy + address + courtesy + "(?:" + grantPrefix + courtesy + ")?";
const leadCue = new RegExp(leadAddress + "(?:你\\s*)?(?:(?:来|先)\\s*)?" +
  "(?:" + delegationVerb + "\\s*@(?<target>" + roleHandlePattern +
  ")|拉着|带着|牵头|组织|统筹|delegate\\b|coordinate\\b|hand.?off\\b)", "iu");
const leadDutyCue = new RegExp(leadAddress + "(?:你\\s*)?(?:(?:来|先)\\s*)?负责" +
  "(?<duty>[^@。！？!?\\r\\n]{1,160}?)[，,、；;]\\s*(?:(?:然后|再)\\s*)?" + delegationVerb +
  "\\s*@(?<target>" + roleHandlePattern + ")", "iu");
const leadAuditDuty = /(?:^|以及|并(?:且|负责)?|和|与|[、，,])\s*(?:独立\s*)?(?:code\s*|代码\s*)?(?:审计|审核|复核|验收|audit|review)(?:\s*(?:代码|改动|结果))?\s*$/iu;
const writingAssignment = new RegExp("(?:指挥|安排|指派|委派|交给|让)\\s*@(" + roleHandlePattern +
  ")\\s*(?:去|来|负责)?\\s*(?:改|修|写代码|落地实现|实现|开发|编码)", "iu");
const assignmentBoundary = /[。!！？?；;\r\n]|\.(?=\s|$)/u;
const conditionalWrite = /是否|考虑|建议|要不要|如果|等我|不要|不用|不必|无需|先别|暂不|讨论|只读|假设|能否|可否|不负责|不指挥|不安排|不做|不授权|不需要|不允许|不能|禁止|确认后|批准后|授权后|同意后|待我|示例|例如|引用|[“”「」『』"?？]|吗/u;
const deferredAssignment = /等我|待我|确认后|批准后|授权后|同意后|(?:先别|暂不|不做|不授权)\s*(?:改|修|写|实现|开工)|[“”「」『』"?？]|吗/u;
const readonlyDelivery = /(?:本次|这次|全程|全部角色|所有角色)[^\n。；;]{0,30}(?:只读|不写入)|(?:不要|禁止|未授权|没有授权|不授权|不允许)\s*(?:写入|写代码|修改|实现)(?=$|[，,。！？；;\r\n])/u;
const reviewAssignment = new RegExp("@(" + roleHandlePattern + ")\\s*(?:去|来|负责)?\\s*(?:查|审|复核|检查|review\\b|audit\\b)", "iu");
const grantPlan = /^(?:可放权|可以放权)(?:[。！!.]?|[\s，,。；;：:]+((?:(?:但(?:是)?|不过|前提是)\s*)?(?:不许|不得|禁止|不准|不允许|不要|不能|仅限|只允许)[\s\S]+))$/u;
const embeddedGrant = /(?:^|[\s，,、（(：:])(?:可以放权|可放权|全程无需我的允许|无需我审批)(?=$|[\s，,、）)。：:！!])/u;

const leaderReadOnly = [
  /^(?:(?:请|本次任务|本次|本轮|这次|全程|各角色|所有角色|保持|严格|但|并)\s*)*(?:只读|(?:只|仅)(?:做(?:只读)?)?(?:分析|调查|排查|讨论|审阅|复核))/u,
  /^(?:(?:please|stay|only)\s+)*read[- ]?only\b/iu,
  /^(?:(?:请|本次|本轮|这次|全程|但|并且)\s*)*(?:不要|禁止|不许|不准|不得|不允许|不能|别|不)\s*(?:(?:修改|更改|改动|改|写入|编辑|变更|动)\s*(?:(?:任何|所有|当前|现有|本地)\s*)*(?:代码|文件|项目|源码|仓库|工作树|工作区)|写代码|写入|动手|落地实现)(?=$|\s)/u,
  /^(?:please\s+)?(?:do not|don't|never)\s+(?:write code|edit files|change (?:the )?(?:code|repository|worktree)|make changes)\s*$/iu,
];
const leaderConfirmation = [
  /(?:不要|禁止|不许|不准|不得|不允许|不能|不想|不|别|先别|暂不|无需|不用|不必)\s*自动(?:采纳|开工|执行|放权|审批|批准|确认)|(?:不|不可|不要|别|不许|暂不)\s*放权/u,
  /(?:等|待|需要|必须|先)(?:我|人类|用户|人工)(?:先)?(?:确认|同意|批准|审批|拍板|授权)/u,
  /(?:确认|批准|同意|审批|拍板|授权)后(?:再)?(?:开工|执行|写入|修改|动手)|(?:开工|执行|写入|修改|动手)(?:前|之前)[^，,。；;]{0,20}(?:确认|批准|审批|拍板|授权)/u,
  /(?:未经|没有)(?:我|用户|人工)(?:的)?(?:确认|同意|批准|审批|拍板|授权)|^(?:请)?(?:只|仅)(?:出|给|提供)(?:我)?(?:方案|计划)/u,
  /(?:先别|暂不|先不要|暂时不要)\s*(?:开工|执行|改代码|写代码|写入)/u,
  /\b(?:do not|don't|never)\s+auto[- ]?(?:approve|start|execute)\b|\b(?:wait for|requires?)\s+(?:my\s+|human\s+)?(?:confirmation|approval)\b|\bask me (?:first|before)\b/iu,
];

const withoutQuotedLines = (text: string) => text.replace(/^\s*>[^\r\n]*/gmu, "");

function leaderDirectives(raw: string): string[] {
  return withoutQuotedLines(raw).replace(leadingGrant, "").replace(leadingMentions, "")
    .split(/[。!！？?；;，,：:\r\n]|\.(?=\s|$)/u)
    .map((clause) => clause.trim().replace(/^(?:[-+*]\s+|\d+[)）]\s*)/u, ""))
    .filter(Boolean);
}

export function leaderExecutionForbidden(text: string): boolean {
  return leaderDirectives(maskRoleMentionCode(text).trim()).some((clause) => leaderReadOnly.some((rule) => rule.test(clause)));
}

export function allowsHandoffEdits(text: string): boolean {
  return !leaderExecutionForbidden(text) && !leaderDirectives(maskRoleMentionCode(text).trim())
    .some((clause) => leaderConfirmation.some((rule) => rule.test(clause)));
}

const handoffAction = /^(?:(?:请|麻烦|拜托|能否|可否|能不能|帮忙|帮我|你|接下来|然后|也|再|先|继续|接手)\s*)*(?:修|改|补|实现|落地|写|编辑|检查|核对|看|调查|分析|审|验证|确认|回答|解释|讨论|处理|接力|接棒|请|接手|please\b|can you\b|could you\b|review\b|check\b|investigate\b|fix\b|implement\b)/iu;

export function requestsHandoffEdit(text: string): boolean {
  const request = maskRoleMentionCode(text).trim().replace(leadingMentions, "");
  return /^(?:(?:请|麻烦|帮我|帮忙|去|继续|接手|负责|please\b|can you\b|could you\b)\s*)*(?:修|改|补|实现|落地|写|编辑|fix\b|implement\b|patch\b|edit\b|update\b|write\b)/iu.test(request);
}

export function findHandoffTargets(text: string): Array<{ handle: string; request: string }> {
  const clean = withoutQuotedLines(maskRoleMentionCode(text))
    .replace(/^(?: {4}|\t).*$/gmu, "").replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\r\n]*"/gu, "");
  const targets = new Map<string, string>();
  for (const clause of clean.split(/[。！!；;\r\n]|\.(?=\s|$)/u)) {
    const mentions = findRoleMentions(clause);
    for (let i = 0; i < mentions.length; i++) {
      const { handle, start, end } = mentions[i]!;
      if (clause[start - 1] === "\\") continue;
      const before = clause.slice(0, start);
      const after = clause.slice(end).replace(/^[\s，,、:：]+/u, "").replace(leadingMentions, "");
      const next = mentions[i + 1]?.start;
      const action = clause.slice(end, next).replace(/^[\s，,、:：]+/u, "");
      const addressed = /^[\s*+#.()（）-]*$/u.test(before) || !!leadingMentions.exec(clause)?.[0].includes(clause.slice(start, end));
      if (/(?:请|麻烦|交给|转交给|递给|请教|有请|请问|问一下|安排|让|handoff to|over to|asking)\s*$/iu.test(before) ||
        handoffAction.test(after) || addressed && /(?:[？?]|[吗呢么])\s*$/u.test(after)) {
        if (!targets.has(handle)) targets.set(handle, (action || after).trim());
      }
    }
  }
  return [...targets].map(([handle, request]) => ({ handle, request }));
}

function grantsPlanApproval(text: string): boolean {
  return text.split(/[。！？；;\r\n]/u).some((clause) => {
    const grant = embeddedGrant.exec(clause);
    if (!grant || /^\s*>/u.test(clause)) return false;
    const prefix = clause.slice(0, grant.index);
    return !/是否|考虑|如果|除非|等我|暂不|不能|不可|不要|别说|不代表|例如|示例|引用/u.test(prefix);
  });
}

export function resolveMessageTaskRoles(roles: readonly RoleProfile[], authorHandle: string | undefined, auditHandle: string | undefined,
  previous: Pick<TaskState, "writerRoleId" | "auditRoleId">, mentioned: string[] = []): [RoleProfile, RoleProfile] | InvalidRoute {
  const selectedAuditor = auditHandle ? matchingRole(auditHandle, roles) : undefined;
  if (auditHandle && !selectedAuditor) return invalid("No matching role @" + auditHandle);
  // Match SQLite's binary handle order even when the browser's role list was just edited.
  const ordered = roles.toSorted((left, right) => {
    const a = [...left.handle];
    const b = [...right.handle];
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
      const difference = a[index]!.codePointAt(0)! - b[index]!.codePointAt(0)!;
      if (difference) return difference;
    }
    return a.length - b.length;
  });
  const writers = ordered.filter(({ id }) => id !== selectedAuditor?.id);
  const author = authorHandle ? matchingRole(authorHandle, roles) :
    writers.find(({ id }) => id === previous.writerRoleId) ?? writers.find(({ defaultAccess }) => defaultAccess === "code") ?? writers[0];
  if (authorHandle && !author) return invalid("No matching role @" + authorHandle);
  const auditors = ordered.filter(({ id }) => id !== author?.id);
  const auditor = selectedAuditor ?? auditors.find(({ id }) => id === previous.auditRoleId) ??
    auditors.find(({ defaultAccess, handle }) => defaultAccess === "audit" && mentioned.includes(handle)) ??
    auditors.find(({ defaultAccess }) => defaultAccess === "audit") ?? auditors[0];
  if (!author || !auditor) return invalid("Configure two distinct roles first");
  if (author.id === auditor.id) return invalid("Use a separate auditor");
  return [author, auditor];
}

export function heldWriterTarget(room: MessageRouteContext): ContinueTarget | undefined {
  const { taskState: state, status } = room;
  if (!state.writerRoleId || !state.auditRoleId || state.finalCommitSha ||
    (!resumable.has(status) && (status !== "idle" || !state.taskBranch))) return;
  return { roleIds: [state.writerRoleId], action: "code" };
}

function coordination(input: MessageRouteInput, clean: string, actors: RoleProfile[], approval: PlanApproval):
  CoordinationRoute | InvalidRoute | undefined {
  const [lead, ...named] = actors;
  const explicit = input.intent === "coordinate";
  const cue = explicit ? undefined : (leadCue.exec(clean) ?? leadDutyCue.exec(clean))?.groups;
  if (!lead || !named.length || (!explicit && !cue)) return;
  const target = cue?.target ? normalizeRoleHandle(cue.target) : undefined;
  const reviewers = target ? named.filter(({ handle }) => handle === target) : named;
  const route: CoordinationRoute = {
    kind: "coordinate", coordinatorRoleId: lead.id, reviewerRoleIds: reviewers.map(({ id }) => id), planApproval: approval,
  };
  let writerHandle = explicit ? input.roleHandle : undefined;
  let auditHandle = explicit ? input.auditHandle : undefined;
  if (!input.intent && !readonlyDelivery.test(clean)) {
    const write = writingAssignment.exec(clean);
    if (write && (!target || normalizeRoleHandle(write[1]!) === target)) {
      const prefix = clean.slice(0, write.index).split(assignmentBoundary).at(-1) ?? "";
      const rest = clean.slice(write.index + write[0].length);
      const suffix = rest.split(assignmentBoundary)[0] ?? "";
      if (!conditionalWrite.test(prefix) && !deferredAssignment.test(suffix + rest.charAt(suffix.length))) {
        const reviewer = reviewAssignment.exec(suffix)?.[1] ?? (cue?.duty && leadAuditDuty.test(cue.duty) ? lead.handle : undefined);
        if (reviewer) {
          writerHandle = write[1];
          auditHandle = reviewer;
        }
      }
    }
  }
  if (!writerHandle && !auditHandle) return route;
  const writer = writerHandle ? matchingRole(writerHandle, named) : undefined;
  const auditor = auditHandle ? matchingRole(auditHandle, actors) : undefined;
  if (!writer || !auditor || writer.id === auditor.id) return invalid("分别点名作者和审计者，例如「安排 @cc 改、@dd 查」");
  return { ...route, writerRoleId: writer.id, auditRoleId: auditor.id,
    reviewerRoleIds: route.reviewerRoleIds.filter((id) => id !== writer.id && id !== auditor.id) };
}

export function resolveMessageRoutePreview(input: MessageRouteInput, room: MessageRouteContext,
  roles: readonly RoleProfile[]): MessageRoutePreview {
  const { status, taskState: state } = room;
  if (!input.text.trim() && (input.intent || !input.attachments?.length)) return invalid("text must be a nonempty string");
  if (input.continueAction && (input.intent !== "continue" || !input.roleHandle)) {
    return invalid("Choose a role for the requested continue action");
  }
  if (status === "stopping" || status === "needs_check") return invalid("Room is waiting for process or Git verification", 409);
  const handles = [...new Set(findRoleMentions(input.text).map(({ handle }) => handle))];
  const handle = input.roleHandle ?? handles[0];
  const active = room.hasActiveJob ?? running.has(status);
  const writer = roles.find(({ id }) => id === state.writerRoleId);
  const raw = maskRoleMentionCode(input.text).trim();
  if (active && state.activeWriterRoleId && !input.intent && !input.reviewTaskHead &&
    (stopWriter.test(raw) || addressedStop.test(raw) && handles.length === 1 &&
      matchingRole(handles[0]!, roles)?.id === state.activeWriterRoleId)) {
    return { kind: "stop_writer", writerRoleId: state.activeWriterRoleId };
  }
  const approval = input.planApproval ?? (grantsPlanApproval(raw) ? "delegated" : "confirm");
  const draft = status === "awaiting_approval" && state.pendingPlan?.epoch === state.mandateEpoch ? state.pendingPlan : undefined;

  const request = raw.replace(leadingGrant, "").replace(leadingMentions, "").trim().replace(leadingGrant, "");
  const startsTask = /^(?:(?:请|帮我|麻烦|please|can you)\s*)*(?:修|改|补|实现|fix\b|patch\b|implement\b)/i.test(request);
  let intent = input.intent;
  if (!intent) {
    if (/^(?:继续|continue|resume)[。！!.]?$/i.test(raw)) intent = "continue";
    else if (active && handle) intent = "discuss";
    else if (handle) intent = startsTask ? "start" : "discuss";
  }
  if (input.reviewTaskHead) {
    if (intent !== "start" && !(active && !input.intent && startsTask)) {
      return invalid("沿用审计提交需要直接开工。若只需只读讨论，请取消沿用当前任务提交。", 400, "review_requires_start");
    }
    if (input.reviewTaskHead !== state.finalCommitSha || !state.worktreePath) {
      return invalid("审阅所对应的任务提交已变更或工作树已清理，请刷新改动后重新确认。", 409, "review_stale");
    }
  }
  const release = !input.intent ? grantPlan.exec(input.text.trim()) : null;
  if (draft && release && approval === "delegated") {
    if (active) return invalid("Wait for the planning turn to finish", 409);
    const constraint = release[1]?.trim();
    return { kind: "delegate_plan", sourceEventId: draft.sourceEventId, constraints: constraint ? [constraint] : [] };
  }
  if (draft && intent) return invalid("Review the pending plan, say 可放权, or stop it first", 409);
  if (state.leaderRoleId && !active && !draft && !release && status !== "interrupted_on_restart" && intent !== "continue" &&
    !input.intent && !input.roleHandle && !input.auditHandle && !input.coordinatorHandle && input.targetHandles === undefined &&
    !input.reviewTaskHead && input.text.trim()) {
    const leader = roles.find(({ id }) => id === state.leaderRoleId);
    if (leader && handles.every((named) => named === leader.handle)) {
      const requiresConfirmation = leaderDirectives(raw)
        .some((clause) => leaderConfirmation.some((rule) => rule.test(clause)) || leaderReadOnly.some((rule) => rule.test(clause)));
      const grant = state.leaderAutoApprove || grantsPlanApproval(withoutQuotedLines(raw));
      const planApproval = requiresConfirmation ? "confirm" : input.planApproval ?? (grant ? "delegated" : "confirm");
      return { kind: "leader", leaderRoleId: leader.id, planApproval };
    }
  }
  if (!intent) return { kind: "note" };
  if (intent === "interrupt") {
    if (!active || !state.activeWriterRoleId || !handle) return invalid("No active writer and reviewer to interrupt", 409);
    const reviewer = matchingRole(handle, roles);
    if (!reviewer) return invalid("No matching role @" + handle);
    if (reviewer.id === state.activeWriterRoleId) return invalid("Pick a different role for the interruption");
    return { kind: "interrupt", reviewerRoleId: reviewer.id, autoContinue: /没问题就让.*继续|if.*(?:fine|ok).*continue/i.test(raw) };
  }
  if (active) {
    const names = intent === "coordinate" ? [input.coordinatorHandle, ...(input.targetHandles ?? [])].filter((name): name is string => !!name)
      : input.roleHandle ? [input.roleHandle] : handles;
    const selected: string[] = [];
    for (const name of names) {
      const role = matchingRole(name, roles);
      if (!role) return invalid("No matching role @" + name);
      selected.push(role.id);
    }
    if (intent === "discuss" && !input.reviewTaskHead) {
      if (!selected.length) return invalid("Mention at least one role for discussion");
      const busy = room.activeRoleIds ?? (state.activeWriterRoleId ? [state.activeWriterRoleId] : []);
      return { kind: selected.some((id) => busy.includes(id)) ? "queue" : "side_discuss", roleIds: selected };
    }
    return { kind: "queue", roleIds: selected };
  }
  if (intent === "continue") {
    const held = writer && roles.some(({ id }) => id === state.auditRoleId) ? heldWriterTarget(room) : undefined;
    const discuss = room.continueTarget?.action === "discuss" ? room.continueTarget : undefined;
    const target = input.continueAction === "code" ? held : input.continueAction === "discuss" ? discuss : discuss ?? held;
    if (!target || (!resumable.has(status) && !(status === "idle" && target.action === "code"))) {
      return invalid("There is no paused task or discussion to continue", 409);
    }
    if (!input.roleHandle) return { kind: "continue", target };
    const role = matchingRole(input.roleHandle, roles);
    if (!role) return invalid("No matching role @" + input.roleHandle);
    if (target.roleIds.includes(role.id)) return { kind: "continue", target: { ...target, roleIds: [role.id] } };
    if (!input.continueAction && held?.roleIds.includes(role.id)) return { kind: "continue", target: held };
    return invalid("This role has no paused action to continue", 409);
  }
  if (status === "interrupted_on_restart") return invalid("Send Continue to resume an interrupted task", 409);
  if (intent === "start" && !allowsHandoffEdits(input.text)) {
    if (input.intent === "start") return invalid("本条消息要求只读或先确认，无法直接开工");
    intent = "discuss";
  }
  if (intent === "start") {
    const result = resolveMessageTaskRoles(roles, handle, input.auditHandle,
      { auditRoleId: state.finalCommitSha ? undefined : state.auditRoleId }, handles);
    if ("kind" in result) return result;
    const [author, auditor] = result;
    if ((state.toolPolicy ?? "full_auto") !== "full_auto" && writer && state.worktreePath && !state.finalCommitSha && writer.id !== author.id) {
      return invalid(`当前任务工作树由 @${writer.handle} 持有，请继续该角色、采纳新方案或先清空任务状态`, 409);
    }
    return { kind: "start", writerRoleId: author.id, auditRoleId: auditor.id };
  }
  let names = input.roleHandle ? [input.roleHandle] : handles;
  if (intent === "coordinate") {
    const coordinator = input.coordinatorHandle && normalizeRoleHandle(input.coordinatorHandle);
    const targets = input.targetHandles?.map(normalizeRoleHandle);
    if (!coordinator || !targets?.length) return invalid("Choose a coordinator and targets");
    if (targets.includes(coordinator) || new Set(targets).size !== targets.length) {
      return invalid("Choose distinct coordination targets other than the coordinator");
    }
    names = [coordinator, ...targets];
  }
  const actors: RoleProfile[] = [];
  for (const name of names) {
    const role = matchingRole(name, roles);
    if (!role) return invalid("No matching role @" + name);
    actors.push(role);
  }
  if (!actors.length) return invalid("Mention at least one role for discussion");
  const route = coordination(input, raw.replace(leadingGrant, ""), actors, approval);
  if ((state.toolPolicy ?? "full_auto") !== "full_auto" && route?.kind === "coordinate" && route.writerRoleId && writer && !state.finalCommitSha) {
    return invalid("Finish the current writing task or adopt a new plan before delegating another delivery", 409);
  }
  return route ?? { kind: "discuss", roleIds: actors.map(({ id }) => id) };
}
